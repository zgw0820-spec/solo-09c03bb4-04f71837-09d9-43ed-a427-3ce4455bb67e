# 构建制品发布页（FastAPI + Docker Compose）

模拟“制品盘挂载在固定挂载点”的发布服务：构建制品盘卸下后挂载路径仍在，
若继续往挂载点写就会占满系统盘。本服务用**本地目录**模拟同一挂载点上的两块卷、
以及卸载后露出的空目录，并在应用层保证任何状态下都不直接写挂载点。

## 目录如何模拟挂载

```
data/
├── mountpoint/            # 挂载点目录：应用永远不直接写；卸载后它就是“露出的空目录”
├── volumes/
│   ├── vol-1/packages/    # 卷 vol-1 的后备目录（含 volume.meta 标记）
│   └── vol-2/packages/    # 卷 vol-2 的后备目录
└── staging/               # 预留暂存目录（当前实现把临时文件放在目标卷内，见下）
```

- “挂载 vol-1”= 应用把读写定向到 `data/volumes` 下对应后备目录；
- “卸载”= 应用状态变为未挂卷，挂载点目录本身保持为空，任何写请求被拒收；
- “换卷”= 一次原子操作把定向从旧卷切到新卷，挂载代号 `generation` 加 1。

> 说明：这是应用层模拟。若要模拟真正的 Linux mount/mount --bind/umount，
> 可在宿主上把后备卷 `mount --bind` 到 `data/mountpoint`，再让服务只读写挂载点；
> 当前实现刻意不直接写挂载点，因此脱挂后绝不会写到露出的空目录（系统盘）。

## 启动

### Docker Compose（交付方式）

```bash
docker compose up --build
# 打开 http://localhost:8000
```

容器把宿主的 `./data` 挂为 `/data`，服务监听 8000 端口，带健康检查。

### 本地直接运行（无 Docker 环境时）

```bash
python3 -m venv --without-pip .venv        # 若系统无 pip，先 bootstrap：python get-pip.py
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

## 网页功能

- 挂载 / 换卷 / 卸载（脱挂）按钮，展示当前挂载卷、`generation`、进行中上传数；
- 实时显示挂载点目录内容（始终为 `[]`）、各卷正式制品数与未发布临时文件；
- 按页面所选卷号选择文件上传，带进度条；上传进行中仍可点击换卷/卸载；
- 当前挂载卷的制品列表与下载链接，2 秒自动刷新。

## 发布页的一致性（本次修复）

故障：两块卷各有一份同名、内容不同的包；值班员在另一个标签页换卷后，
点原列表的下载按钮，拿到的是**新卷**的同名包（旧行没有绑定它被列出时的挂载）。

修复要点：

1. **原子快照**：新增 `GET /api/snapshot`，在锁内一次性取 `mounted`、`generation`
   （`artifacts_mounted`）与制品行，三者保证来自同一次挂载；并附单调递增的
   `snapshot_seq` 和进程级 `boot_id`。
2. **迟到刷新不覆盖**：页面只应用 `snapshot_seq` 更大的响应；先发出、后到达的旧响应
   一律丢弃。服务端重启（`boot_id` 变化）时重置序号。
3. **行绑定挂载**：每个制品行携带它被列出时的 `volume_id` + `generation`，点击时：
   - 先按页面当前快照核对，旧行直接提示刷新、不发起下载；
   - 再取一次最新快照复核，仍一致才发起；
   - 下载 URL 带 `?volume_id=…&generation=…`，服务端在锁内二次校验，不符返回 409
     只提示刷新，**不会按当前卷发送同名包**。
   - 换卷、脱挂、重新挂回原卷（代号已变）都按旧行处理。
4. **在途下载不被打断**：下载在锁内打开文件句柄，之后 streaming；换卷只影响新的请求，
   已开始的下载继续传完原包。页面用隐藏 iframe 触发下载，不受刷新影响。
5. **直连 API 不变**：`GET /api/artifacts/download/{filename}` 不带参数时仍按
   “当前挂载卷”供包；只有页面带上的 `volume_id`/`generation` 参与校验。

## 关键正确性设计

1. **未挂卷 / 卷号不符拒收**：上传入口在锁内校验，未挂卷或页面卷号 ≠ 当前挂载卷一律 `409`。
2. **旧包在新包完整发布前可下载**：上传先写同目录隐藏临时文件 `.staging.<uuid>.<name>`，
   列表与下载接口都隐藏该前缀；完整接收 + `flush + fsync` 后用 `os.replace` 原子改名发布，
   改名前任何时刻下载到的都是旧包。
3. **上传中可换卷，换卷先于发布生效则退回**：
   - 上传入口记录当时的 `generation`；
   - 流式接收每个分块前检查代号，发现变化立即中止（提前失败，不再读客户端数据）；
   - 提交发布时在锁内再次复核挂载卷与代号，任一不符即删除临时文件并返回 `409`；
   - 临时文件只可能存在于“入口时捕获的旧卷”目录，**新卷与挂载点空目录全程不会被写入**。
4. **不占系统盘**：应用没有任何代码路径以 `data/mountpoint` 为写入目标，
   `/api/mountpoint` 可随时核对该目录为空。
5. 文件名/卷号白名单校验，杜绝路径穿越；下载在锁内打开文件，避免换卷竞态；
   上传有 2 GiB 体积上限。

## API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 发布页 |
| GET | `/api/status` | 挂载状态、generation、各卷制品/临时文件统计 |
| GET | `/api/snapshot` | 原子快照：mounted / generation / 制品行 + snapshot_seq / boot_id（页面刷新用） |
| GET | `/api/mountpoint` | 直接查看挂载点目录内容（应为空） |
| POST | `/api/mount` `{"volume_id":"vol-1"}` | 挂载（已挂别的卷则 409，同卷幂等） |
| POST | `/api/unmount` | 卸载（脱挂） |
| POST | `/api/swap` `{"volume_id":"vol-2"}` | 原子换卷，上传中也可调用 |
| POST | `/api/volumes` | 新建模拟卷 |
| GET | `/api/artifacts` | 当前挂载卷的已发布制品（自带 mounted/generation） |
| GET | `/api/artifacts/download/{filename}` | 下载（未挂卷 409，别的卷没有该文件则 404） |
| GET | `/api/artifacts/download/{filename}?volume_id=&generation=` | 页面行下载：校验该行仍属当前挂载，否则 409 提示刷新 |
| POST | `/api/artifacts/upload?volume_id=vol-1&filename=x.tgz` | 按卷号上传发布（原始 octet-stream） |

## 实测

```bash
.venv/bin/python -I tests/e2e_test.py
```

脚本自动拉起服务、使用独立 `data/` 目录，覆盖 47 项断言，包括：

- 脱挂状态上传/下载拒收，挂载点与卷目录零残留；
- 卷号不符拒收、卷号相符上传后下载内容 SHA-256 一致；
- 慢速上传（节流请求体）期间旧包持续可下载；
- **上传中换卷**：换卷立即生效、进行中的上传收到 409、旧卷临时文件被清理、
  新卷与挂载点无任何写入、文件系统层面无残留；
- **上传中脱挂**：同样 409 回滚，脱挂期间新上传一律拒收；
- 卷间数据隔离、重复挂载冲突/幂等等；
- **两卷同名不同内容**：快照卷号/代号/制品行同源、换卷后旧行下载 409 且不返回字节、
  直连 API 仍按当前卷供包、脱挂与重新挂回原卷后旧行仍 409、刷新后新行下载到原卷内容、
  换卷不打断在途下载、并发快照序号单调不重复。

页面回归（真实无头浏览器，Playwright）：

```bash
npm i playwright-core && npx playwright-core install chromium-headless-shell
node tests/ui_test.mjs                 # 自行拉起服务
ARTIFACT_URL=http://127.0.0.1:8000 node tests/ui_test.mjs   # 复用已运行服务
```

覆盖 10 项：换卷后点旧行只提示刷新且**没有发出下载请求**、脱挂/重新挂回原卷同样拒发、
刷新后新行下载到正确卷内容、人为制造的“旧快照先拿到后交付”不覆盖新结果、
换卷不打断在途下载。

## 已知限制（未完成项）

- **Docker Compose 未在本环境实测**：本沙箱无 Docker CLI 且 seccomp 禁止创建用户命名空间，
  `dockerd` 无法启动。已完成 `docker compose config` 校验（配置可展开、镜像/端口/数据卷正确），
  并在与 Dockerfile 等价的环境（同 `requirements.txt`、同 `uvicorn app.main:app --host 0.0.0.0 --port 8000`、
  独立数据目录）跑通全部 47 项 API 测试与 10 项浏览器测试。交付前请在装有 Docker 的机器上
  `docker compose up --build` 复核。
- 挂载状态与快照序号保存在单进程内存中，多 worker / 重启后回到“未挂卷”（卷上文件不丢，
  `boot_id` 变化会让页面重置序号）；多进程部署需要把状态放到 Redis/文件锁。
- 为应用层目录模拟，未执行真正的 `mount(2)`/`umount(2)` 系统调用（容器内也默认无此权限）。
- 无认证鉴权、无制品删除/版本管理、无断点续传。
- 上传体积上限固定 2 GiB。
