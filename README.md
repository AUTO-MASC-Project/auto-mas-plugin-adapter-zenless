# @auto-mas/auto-mas-plugin-adapter-zenless

通过绝区零一条龙运行绝区零自动化任务。

> **仅支持 Windows。** 在其他系统上，添加和运行托管时都会报错。

## 桌面分身

桌面分身是 Windows 的子会话，同样仅支持 Windows。主桌面和分身是两个 Windows 会话，插件按会话区分进程：任务只结束自己所在桌面的绝区零。

## 开发

在本仓运行 `corepack yarn install --immutable`、`corepack yarn typecheck` 和 `corepack yarn build`。将本仓作为 `zenless` 的官方开发工作区登记到 MASuzuran，即可在「插件配置 → 加载插件」中使用。

源码取自 [AUTO-MAS-Cordis-Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/zenless)，本仓独立维护。
