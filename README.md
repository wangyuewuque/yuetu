# 阅图（YueTu）

一个**离线**的 Windows 桌面看图工具：打开就看，需要时改一改，改完导给别人。

不做素材管理，不做云端同步，不上传任何图片。

## 下载

最新版本 **1.0.0**，Windows 10 / 11 x64。发布页：<https://github.com/wangyuewuque/yuetu/releases/latest>

| 版本 | 文件 | 大小 | 说明 |
|---|---|---|---|
| 安装版 | `YueTu-1.0.0-x64.exe` | 91 MB | 安装时可自选安装目录与图片数据目录 |
| 免安装 | `YueTu-1.0.0-x64.zip` | 125 MB | 解压后直接双击 `阅图.exe` |

安装步骤：

1. 打开发布页，点对应文件下载。
2. 双击安装包。若弹出「Windows 已保护你的电脑」，点**更多信息 → 仍要运行**——安装包用的是自签名证书，不是病毒。
3. 选择安装目录与数据目录，一路下一步。

**注意**：AI 抠图、AI 超分、离线 OCR 的模型不随安装包分发，首次使用某项功能时才会下载，所以刚装好找不到那几项模型是正常的。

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

## 许可证

本项目代码以 **MIT** 发布，全文见 `LICENSE`。

随安装包分发的第三方组件按各自许可证执行，其中 **libvips / libheif 为 LGPL-3.0**，它们以可单独替换的独立文件形式存在。完整的组件清单、版本与实际路径见 `NOTICE.md`。

对外描述时请用「本项目代码 MIT，第三方组件按各自许可证分发」，不要说「整个软件是 MIT」。

## 关于名字

「阅图」在软件领域有多个同名产品（阅图ViewPics、喜丁阅图等）。本项目与它们没有任何关联，只是名字相同。