# WB Rune

WB Rune 是一个轻量的 macOS 原生对话客户端。它连接腾讯 CodeBuddy Code CLI，通过 ACP 发起对话，用系统自带的 WKWebView 显示界面。

> A lightweight native macOS desktop client for CodeBuddy Code CLI.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/session-dark.webp">
  <img src="docs/images/session-light.webp" alt="WB Rune 的项目会话界面，包含左侧会话列表、右侧对话、代码块和回合用量。" width="1136">
</picture>

*界面演示。图中账号、项目、对话和回合数据均为示例。*

## 它解决什么问题

如果日常只需要对话、切换模型和回看项目会话，启动完整的桌面 IDE 或工作台会带进许多额外功能。WB Rune 把这些日常操作放进一个小窗口。CLI 继续负责登录、模型请求和 Agent 工具，使用者可以用自己的 CodeBuddy 账号。

- 按项目打开、搜索和管理会话，支持多选删除。
- 切换模型和思考程度，支持图片输入和文件引用。
- 展开思考过程，查看 CLI 提供的回合积分、输出速度和思考用时。
- 支持深浅主题、快捷键、复制回复和 Markdown 导出。

## 安装和使用

1. 前往 [Releases](../../releases) 下载 `WB-Rune-0.3.0-macOS-universal.zip`。通用包包含 Apple Silicon 和 Intel 版本，最低系统为 macOS 13。
2. 按 [CodeBuddy Code 官方安装指南](https://www.codebuddy.ai/docs/cli/installation) 安装 CLI。在终端运行 `codebuddy --version` 确认安装，再运行 `codebuddy` 完成首次登录。
3. 解压 ZIP，把 `WB Rune.app` 拖进「应用程序」并打开。下载包使用临时签名。若 macOS 要求验证开发者，可以先核对发布页提供的 SHA-256，或按下方步骤自行构建。
4. 点「打开项目」选择工作目录，再点「新建会话」。输入框内用 `@` 引用文件，用 `/` 查看命令，用 `+` 添加附件。

如 CLI 已安装，但 WB Rune 找不到它，可以从终端指定可执行文件：

```sh
WB_RUNE_CLI="$(command -v codebuddy)" "/Applications/WB Rune.app/Contents/MacOS/wb-rune"
```

## 从源码构建

安装 [Rust](https://www.rust-lang.org/tools/install) 和 Xcode Command Line Tools，然后在源码目录运行：

```sh
WB_RUNE_APP_PATH="$PWD/dist/WB Rune.app" ./build-app.sh
open "$PWD/dist/WB Rune.app"
```

构建通用 ZIP：

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
./package-macos.sh
```

## 数据和上游

安装包包含 WB Rune 客户端和界面资源。CLI 由用户单独安装。会话由本机 CLI 管理，运行日志和本地 UI 状态写入使用者的 Mac。模型请求按 CodeBuddy 的服务配置发送。讨论问题时，请先确认截图和日志中没有账号、路径、聊天内容或凭证。

WB Rune 是独立项目。CodeBuddy 和 WorkBuddy 是对应上游产品。应用代码采用 [MIT 许可](LICENSE)，Inter 字体采用 [SIL Open Font License 1.1](Resources/fonts/Inter-OFL.txt)。
