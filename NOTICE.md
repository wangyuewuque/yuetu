# 第三方组件与许可证（NOTICE）

阅图（YueTu）**自己写的代码**以 MIT 发布。安装包里同时包含第三方组件，它们按各自的许可证分发。
其中 **libvips 和 libheif 是 LGPL-3.0**，有额外义务——这是上传 GitHub / 发布 Release 时唯一需要认真对待的一条，见第 2 节。

核对日期：2026-12-15　对应版本：阅图 1.1.1（依赖清单与 1.1.0 一致）

核对方式：读 `node_modules/*/package.json` 的 license 字段与包内 LICENSE 文件、`dist/win-unpacked/resources/app.asar` 的实际内容、上游模型卡与仓库。下面的位置和版本都是从实际产物里查出来的，不是凭印象写的。

---

## 1. 随安装包分发

用户在 exe 里就能拿到的：

| 组件 | 版本 | 许可证 | 用途 | 在包里的位置 |
| --- | --- | --- | --- | --- |
| Electron | 43.3.0 | MIT | 桌面运行时（含 Chromium、Node.js） | 安装根目录，附 `LICENSE.electron.txt`、`LICENSES.chromium.html.gz` |
| sharp | 0.35.5 | Apache-2.0 | 解码 / 缩放 / 编码 | `resources/node_modules/sharp` |
| @img/sharp-win32-x64 | 0.35.5 | Apache-2.0 AND LGPL-3.0-or-later | sharp 的 Windows 原生实现，内含 libvips | `resources/node_modules/@img/sharp-win32-x64` |
| @img/colour | 1.1.0 | MIT | 色彩空间转换 | `resources/node_modules` |
| detect-libc | 2.1.2 | Apache-2.0 | libc 探测 | `resources/node_modules` |
| semver | 7.8.6 | ISC | 版本号比较 | `resources/node_modules` |
| @paddleocr/paddleocr-js | 0.4.2 | Apache-2.0 | 本地离线 OCR | `resources/app.asar` → `build/renderer/ocr-local.js` |
| @techstark/opencv-js | 4.10.0 | Apache-2.0 | OCR 图像预处理 | 同上 |
| onnxruntime-web | 1.31.1 | MIT | OCR 推理 | 同上 |
| clipper-lib | 6.4.2 | BSL-1.0 | OCR 多边形裁剪 | 同上 |
| js-yaml | 4.3.2 | MIT | OCR 配置解析 | 同上 |
| UTIF.js | — | MIT（© 2017 Photopea） | TIFF 解码 | `vendor/utif.js` |
| libheif（Emscripten 构建） | 未标注 | LGPL-3.0 | HEIF / AVIF 解码 | `vendor/libheif-bundle.js` |

OCR 那一组是 esbuild 内联进 `ocr-local.js` 的（构建后 10.51 MB 单文件），所以产物里没有单独的 paddleocr / opencv 目录，别去找。

`vendor/` 里的两个 LICENSE 文件会随源码进仓库，构建后也留在 app.asar 内，**不要删**。

---

## 2. LGPL-3.0 组件（重点）

### libvips

- 文件：`resources/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll`、`libvips-cpp-8.18.7.dll`
- 上游：https://github.com/libvips/libvips
  （上游自身是 LGPL-2.1-or-later；sharp 的 Windows 预编译包在 package.json 里声明为 `LGPL-3.0-or-later`，按更严的这个来）
- 合规方式：LGPL-3.0 第 4(d)(1) 条允许「共享库机制」——这两个是独立 DLL，用户可以用自己编译的同接口版本直接覆盖替换，不需要重新编译阅图。
- 替换步骤：关闭阅图 → 把新 DLL 覆盖到上面那个目录 → 重新打开。

### libheif

- 文件：`vendor/libheif-bundle.js`（源码），构建后进 `resources/app.asar`
- 上游：https://github.com/strukturag/libheif
- 它以独立 JS / WASM 文件存在，没有和阅图自己的代码混编，可以整体替换同名文件。
- 许可证全文已经在仓库里：`vendor/LICENSE-libheif.txt`（LGPL-3.0 全文，166 行）

### 上传仓库前要做的三件事

1. 保留 `vendor/LICENSE-libheif.txt`，清理仓库时别顺手删掉
2. Release 说明里写一句：「安装包内含 LGPL-3.0 的 libvips 与 libheif，许可证与源码地址见 NOTICE.md」
3. 对外别说「整个软件是 MIT」，正确说法是「本项目代码 MIT，第三方组件按各自许可证分发」

---

## 3. 运行时下载，不随安装包分发

这些是软件第一次用到时从上游下载的，安装包里一个字节都没有（这一点代码注释里也写明了，是为了控制体积）：

| 组件 | 版本 | 许可证 | 下载源 |
| --- | --- | --- | --- |
| onnxruntime-web 运行时（4 个文件） | 1.31.1 | MIT | jsdelivr / unpkg |
| BiRefNet-lite 512 fp16 | — | MIT（© 2024 ZhengPeng；© 2026 Studio Ludens V.O.F.） | HuggingFace `studioludens/birefnet-lite-512` |
| PP-OCRv5 mobile det / rec | — | Apache-2.0（PaddleOCR / 百度） | paddle-model-ecology.bj.bcebos.com |
| Real-ESRGAN ncnn-vulkan（Windows） | 20220424 | BSD-3-Clause（© xinntao） | GitHub `xinntao/Real-ESRGAN` v0.2.5.0 |

严格说这些不是你分发的（是用户从上游下载），许可证义务最轻。但 README 里保留这张表，别人问起来有据可查；将来如果改成把模型打进 Release，就必须按上表逐个附声明，尤其注意 BiRefNet 的版权行要带上 Studio Ludens 那一句。

---

## 4. 只在打包时用、不进成品

electron-builder（MIT）、esbuild（MIT）、TypeScript（Apache-2.0）、@electron/packager（MIT）。

---

## 5. 本项目代码

MIT，全文见仓库根目录的 `LICENSE`，版权署名 wangyuewuque。

---

## 附：本次核对的局限

- 组件清单取自 `dist/win-unpacked`（2026-12-15 打包）的实际内容，不是只读 package.json
- Electron 自带的 Chromium 第三方组件有上千个，全部列在安装目录的 `LICENSES.chromium.html.gz` 里（2.1 MB），本文不重复
- `vendor/libheif-bundle.js` 是压缩后的构建产物，内部没有保留版本号，所以只能写「未标注」
- 许可证判断以各包 `package.json` 的声明为准；上游若变更声明，需要重新核对