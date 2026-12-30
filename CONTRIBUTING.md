# 参与贡献

感谢关注阅图！本项目是面向 Windows 10 / 11 x64 的离线桌面看图工具。提交反馈或代码前，请先阅读本指南。

## 反馈问题

- 通过 [Issues](https://github.com/wangyuewuque/yuetu/issues) 反馈，优先选择合适的模板：Bug 报告、功能建议或使用问题。
- 提交 Bug 前请先搜索是否已有相同问题；请附上 Windows 版本、阅图版本（设置右上角可查看）、安装方式（安装版 / 免安装版）、复现步骤、期望结果、实际结果和必要的截图或日志。
- 截图、文件路径等内容如包含个人隐私，请先打码或裁剪。
- 请不要在公开 Issue 中粘贴账号、密钥、私人文档内容等敏感信息。

## 开发环境

- Windows 10 / 11 x64
- Node.js 20 及以上

常用命令：

```bash
npm install
npm run build:src      # 编译 src → build
npm run typecheck      # 类型检查
npm start              # 启动开发版
```

打包：

```bash
npm run dist           # 需要 certs/ 下的自签证书
npm run dist:unsigned  # 没有证书时使用
```

## 提交 Pull Request

1. 先开 Issue 说明要解决的问题，或关联已有 Issue。
2. 从 `main` 创建分支，保持改动聚焦，避免混入无关格式化和构建产物。
3. 在 PR 描述中写明：改动内容、关联 Issue、验证方式和结果。
4. UI 或交互改动请附上截图或录屏，并注明测试的 Windows 版本。
5. 提交前运行 `npm run typecheck` 和 `npm run build:src`；如涉及其他模块，请一并运行相关检查。

## 许可证与第三方组件

提交代码即表示同意以 MIT 许可证发布本项目代码。涉及第三方组件或资源时，请遵守 `NOTICE.md` 以及 `vendor/`、`src/native/` 中相应的许可证要求，并同步更新 `NOTICE.md`。
