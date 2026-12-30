# 阅图（YueTu）

一个**离线**的 Windows 桌面看图工具：打开就看，需要时改一改，改完导给别人。

不做素材管理，不做云端同步，不上传任何图片。

## 下载

最新版本 **1.1.1**，Windows 10 / 11 x64。发布页：<https://github.com/wangyuewuque/yuetu/releases/latest>

| 版本 | 文件 | 大小 | 说明 |
|---|---|---|---|
| 安装版 | `YueTu-1.1.1-x64.exe` | 91 MB | 安装时可自选安装目录与图片数据目录；支持自动更新 |
| 免安装 | `YueTu-1.1.1-x64.zip` | 125 MB | 解压后直接双击 `阅图.exe` |

直接下载：[安装版](https://github.com/wangyuewuque/yuetu/releases/download/v1.1.1/YueTu-1.1.1-x64.exe) · [免安装版](https://github.com/wangyuewuque/yuetu/releases/download/v1.1.1/YueTu-1.1.1-x64.zip)

> 遇到问题或有功能建议？欢迎到 [Issues](https://github.com/wangyuewuque/yuetu/issues) 反馈。提交前请先搜索是否已有相同问题；报 bug 时请附上 Windows 版本、阅图版本、复现步骤和截图。

安装步骤：

1. 打开发布页，点对应文件下载。
2. 双击安装包。若弹出「Windows 已保护你的电脑」，点**更多信息 → 仍要运行**——安装包用的是自签名证书，不是病毒。
3. 选择安装目录与数据目录，一路下一步。

**注意**：AI 抠图、AI 超分、离线 OCR 的模型不随安装包分发，首次使用某项功能时才会下载，所以刚装好找不到那几项模型是正常的。

### 文件校验（SHA-256）

- `YueTu-1.1.1-x64.exe`：`5058b42b8adabe69583e908780c9f1fd9017aa3eac8529afa3eb52c42185d407`
- `YueTu-1.1.1-x64.zip`：`1da990ffc550f6e7139bb79a23811474a97b020089a78a510e447fd845fb63f8`

下载后可在 PowerShell 中核对：

```powershell
Get-FileHash .\YueTu-1.1.1-x64.exe -Algorithm SHA256
Get-FileHash .\YueTu-1.1.1-x64.zip -Algorithm SHA256
```

计算结果应与上方一致，也与 Release 页公布的 SHA-256 一致。

## 更新

安装版启动约 10 秒后会去 GitHub Release 看一眼有没有新版本：有的话窗口底部出现「发现新版本 x.y.z」，点「下载并安装」→「安装并重启」即可，设置和图片数据不动。更新包优先走国内镜像（`ghfast.top` / `gh-proxy.org` / `gh-proxy.com`）下载、自动选最快的一条，失败换源并支持续传；下完按 GitHub 公布的 SHA-256 校验，校验不过不会安装。安装包下到数据目录的 `updates` 文件夹。也可以手动检查：按 F1 打开设置，点右上角的版本号。免安装（zip）版不会自动更新，重新下载新 zip 覆盖即可。

### 1.1.1 更新内容

- 新增：工作台框选拖到底部自动滚动；框选时用滚轮翻页保留上方已选内容
- 新增：工作台支持跨文件夹剪切粘贴，原文件夹即时刷新；粘贴后自动跳到新图片并选中
- 新增：左上角「已选 N 张」后显示操作状态（已复制 / 已剪切 / 已粘贴）
- 新增：全选前加「多选」开关，开启后点选等同按住 Ctrl，可连续加选或取消
- 新增：工作台「移动到文件夹」记住上次位置，关闭软件后清空
- 修复：多个文件夹间剪切粘贴后原文件夹仍显示旧文件、缩略图偶尔变黑、双击提示不存在
- 修复：工作台删除文件夹时偶发提示被占用或要求管理员权限，现在自动释放占用并等待重试
- 修复：自动更新「打开下载页」兜底链接拼写错误
- 调整：启动开发版脚本改用相对路径，移动目录后仍可使用

### 1.1.0 更新内容

- 新增：安装版自动更新（检查 GitHub Release、下载安装包、覆盖安装并重启）；设置里的版本号可点击手动检查
- 新增：AI 组件下载日志（切换下载源、每 10% 进度、下载结果写入数据目录 logs）
- 修复：AI 抠图时鼠标经过面板再回到图片，笔刷光标丢失
- 修复：AI 抠图擦除后的撤销三处统一（右键、Ctrl+Z、面板上的左箭头）
- 修复：AI 抠图计算中退出编辑会落到浏览态完成抠图；计算期间禁止切换
- 修复：工作台框选——空白处拖不出框选框、拖到图片变成拖动图片、拖出图片区会选中工具栏按钮文字；跨行框选改成按格子实际相交选取
- 调整：单张浏览右键菜单「进入全屏」改为「全屏」，并在其下新增「工作台」（F9）

## 功能

**浏览**

- 单张浏览 / 工作台网格 / 多文件夹同时打开，三种视图互相同步
- 胶片条随时调出；方向键翻页；滚轮缩放、拖拽平移
- 支持 JPG / PNG / WebP / GIF / BMP / TIFF / HEIC / AVIF / ICO；解不了的格式会明说原因，不静默失败

**编辑**

- 裁剪旋转：同一画布、同一坐标系，预设比例、自由裁剪、透视矫正
- 标注：直线、箭头、矩形、椭圆、画笔、套索、文字，支持批量改样式
- 调色：色阶、曲线、白平衡、LUT
- 扫描：本地离线 OCR 识别文字
- 抠图：本地 AI 抠图，边缘可修

**导出**

- 三档：普通 / 压缩 / 增强
- 尺寸可自定义，也可选 A4 / A5；增强档支持 2K / 4K / 8K 与 AI 超分
- 多页 PDF、批量导出（一次最多 10 张）、文字水印

**AI 能力全部本地离线**

模型不随安装包分发，首次使用按需下载，安装包内一个字节都不放。

| 用途 | 模型 | 许可证 |
|---|---|---|
| 抠图 | BiRefNet-lite 512 fp16 | MIT |
| OCR | PP-OCRv5 mobile | Apache-2.0 |
| 超分 | Real-ESRGAN ncnn-vulkan | BSD-3-Clause |

## 环境

- 运行：Windows 10 / 11 x64
- 开发：Node.js 20 以上

## 开发

```bash
npm install
npm run build:src      # 编译 src → build
npm start              # 启动开发版
npm run typecheck      # 类型检查
```

## 打包

```bash
npm run dist           # 需要 certs/ 下的自签证书
npm run dist:unsigned  # 没有证书时用这个
```

产物在 `dist/`。安装包使用自签名证书，Windows SmartScreen 会提示「未知发布者」，属正常现象。

## 目录结构

```
src/main      主进程：窗口、协议、缩略图、AI 下载与推理调度
src/renderer  渲染层：界面与交互
src/shared    两端共用的算法：几何、标注、色彩、导出、PDF
src/native    随包的原生小工具
build         installer.nsh（安装器脚本）；main/renderer/shared 是编译产物
tools         构建、打包、签名与验收脚本（本地开发用，不进仓库）
vendor        第三方解码器（libheif、UTIF）
fixtures      测试素材，体积大，不进仓库
docs          需求规格书与交互方案，不进仓库
```

## 反馈与贡献

- 遇到问题或有功能建议：请到 [Issues](https://github.com/wangyuewuque/yuetu/issues) 反馈，优先使用内置的 Bug / 功能建议 / 使用问题模板。
- 想参与改进：请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 许可证

本项目代码以 **MIT** 发布，全文见 `LICENSE`。

随安装包分发的第三方组件按各自许可证执行，其中 **libvips / libheif 为 LGPL-3.0**，它们以可单独替换的独立文件形式存在。完整的组件清单、版本与实际路径见 `NOTICE.md`。

对外描述时请用「本项目代码 MIT，第三方组件按各自许可证分发」，不要说「整个软件是 MIT」。

## 关于名字

「阅图」在软件领域有多个同名产品（阅图ViewPics、喜丁阅图等）。本项目与它们没有任何关联，只是名字相同。