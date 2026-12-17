<p align="center">
  <img src="icons/siri-llm.png" width="112" alt="mySiri 图标">
</p>

<h1 align="center">mySiri</h1>

<p align="center">
  <strong>同一把 API Key，让 Siri 按场景选择模型、思考等级和联网方式。</strong>
</p>

<p align="center">
  iPhone · Shadowrocket · <a href="https://github.com/highway-data/mySiri/tree/v1.9.0-hardened">v1.9.0-hardened</a>
</p>

<p align="center">
  <a href="https://raw.githubusercontent.com/highway-data/mySiri/main/Siri.LLM.shadowrocket.sgmodule">订阅手机模块</a> ·
  <a href="docs/MOBILE-1.9.md">配置与回退</a> ·
  <a href="docs/DEVELOPMENT.md">开发说明</a>
</p>

mySiri 通过 Shadowrocket 接管 iPhone 上原本交给千问的 Siri 请求，转给你选择的模型。**只填一把 OpenAI API Key**，就能让同一个 GPT 模型在日常对话时用低档思考、写作时用高档思考。也可以让 Gemini 负责识图、Claude 负责写作，各家密钥独立保存。

## 在手机上管理 8 个场景

| 概览与快捷模式 | 场景管理 | 深度分析设置 |
|:---:|:---:|:---:|
| <img src="docs/mobile/overview.png" width="245" alt="概览页可切换快速、均衡、专业和原生千问"> | <img src="docs/mobile/scenes.png" width="245" alt="八个使用场景分别显示模型、档位和联网策略"> | <img src="docs/mobile/analysis.png" width="245" alt="深度分析场景独立选择高档思考、自动联网和一百秒等待上限"> |

*截图来自本版本设置面板的手机尺寸模拟，密钥状态、模型配置和用量均为示例。*

在「模型」里设好默认服务商，再到「场景」只改有特殊要求的项目。留空的项目沿用默认配置。同一服务商的多个场景共用密钥。

| 场景 | 你可以这样用 | 思考与联网示例 |
|---|---|---|
| 日常对话 | “今天星期几？” | 低 · 不联网 |
| 联网搜索 | “今天有什么科技新闻？” | 中 · 强制联网 |
| 深度分析 | “分析一下这两个方案的优劣。” | 高 · 自动联网 |
| 视觉智能 | 用相机识别物品、追问细节 | 中 · 不联网 |
| 写作工具 | 起草邮件、校对、改写、提炼要点 | 高 · 不联网 |
| 翻译 | “把这段话翻译成英文。” | 低 · 不联网 |
| 长文总结 | “总结一下这篇文章。” | 中 · 不联网 |
| 绘图 | “画一张雪山风景图。” | 独立选择出图模型 |

上表是一套可选配置。场景识别在手机上按关键词运行，无需额外请求模型。每个场景还可设定等待时间、回答长度、提示词和失败处理。绘图需要支持工具调用的对话模型，并单独配置出图服务。

## 只改这一次回答

唤起 Siri 的千问扩展后，把口令放在问题开头。

- **“快速回答，地球到月球有多远？”** 本次使用低档思考。
- **“用 GPT 深度思考并联网查一下最近的行业趋势。”** 同时指定服务商、思考等级和强制联网。
- **“不要联网，帮我润色这封邮件。”** 本次关闭搜索。
- **“原版千问，明天天气怎么样？”** 本次直接交给千问。

「快速回答」「仔细想想」「深度思考」「极限思考」「最高等级思考」依次对应 `low`、`medium`、`high`、`xhigh`、`max`。实际档位取决于模型与接口。语音指定优先于快捷模式和场景设置，下一次自动回到已保存的配置。

想连续使用千问，可以在概览里选 **10 分钟**、**1 小时**，也可以一直切到「原生千问」。切回「均衡」即可恢复分场景配置。

## 看清谁在回答

- **联网状态**　自动模式按时效关键词启用搜索。强制模式拿不到可核实的搜索结果时会提示失败。普通模式下搜索降级也会说明。
- **回答署名**　在「设置 → 通用」选择简洁、标准或详细。优先使用接口回传的型号，缺失时标明取自配置。思考等级显示请求档位。iOS 写作工具正文不加署名。
- **用量与耗时**　在概览查看最近请求、备用模型、各场景成功次数、Token 和平均耗时。未返回的用量单独标识，费用以服务商账单为准。
- **隐私与兜底**　切换服务商时不复用原服务商的本地会话。若开启跨服务商兜底，备用服务商会收到当前问题和本次附图。敏感场景可选「显示错误，不兜底」。会话、识图照片、绘图缓存和统计可以分别清理。

## 安装与更新

需要已能使用 Siri 千问扩展的 iPhone，以及支持 WebView 脚本的 Shadowrocket。模块依赖 HTTPS 解密，启用前请确认信任证书、模块来源和目标域名。模型请求会发送给你配置的服务商，调用可能产生费用。

**首次安装**　在 Shadowrocket 的「配置 → 模块」添加下面的订阅地址，启用模块后重新连接。

```text
https://raw.githubusercontent.com/highway-data/mySiri/main/Siri.LLM.shadowrocket.sgmodule
```

**打开设置**　进入「iOS 设置 → 千问 → 反馈与申诉」，在「模型」里选择服务商并填写 API Key，再到「场景」保存各项设置。请勿把密钥写进仓库、订阅链接或反馈截图。

**以后更新**　已订阅上面 `main` 地址的用户，在原条目上点「更新」并重新连接即可。到面板「设置 → 关于」核对版本。固定在旧标签的订阅需先换成上面的地址。每个版本的模块引用对应标签下的四个脚本。

## 兼容性与验证

内置 OpenAI、Gemini、Claude、Grok、DeepSeek，也可配置中转和自定义服务商。不同模型支持的识图、搜索、绘图和推理能力各异。

本版重点是 **iPhone + Shadowrocket**。移动端专项测试 19 组通过，已用模拟接口检查场景切换、设置回读和手机尺寸布局。iPhone 真机与真实模型账号仍待验证。详见[移动端使用与复验](docs/MOBILE-1.9.md)。

其他入口见 [Mac 本地桥接](mac-bridge/README.md) 和 [其他代理工具的用法](docs/USAGE.md)。本次未对 Mac 桥接做专项升级。

## 来源与许可

mySiri 由 [highway-data](https://github.com/highway-data) 基于 baby 的 [SirilLM/siri-llm](https://github.com/SirilLM/siri-llm) 定制，保留原项目的 [MIT 许可](LICENSE)。脚本包含 [@nsnanocat/util](https://github.com/NSNanoCat/util)，相关许可见 [NOTICE](NOTICE) 与 [Apache-2.0](licenses/NSNanoCat-util.txt)。

本项目仅供学习交流，与千问及其关联公司无关。请在合法合规的前提下使用。

## 致谢

- [@Rabbit-Spec](https://github.com/Rabbit-Spec)：提交了续聊、Gemini 原生画图和断流重试的修复，重做了设置面板的界面，并在 iOS 和 Mac 上测试。
- [@macdaox](https://github.com/macdaox)：提交了 Quantumult X 远程重写导入报错的修复（去掉配置文件的段头），并在真机上测试。
- [@leozvc](https://github.com/leozvc)：提交了 Shadowrocket 的支持（专用模块、存储删除和平台识别）。
- [@lijedi](https://github.com/lijedi)：提供了小火箭真机跑通文字问答的配置（WebView 引擎、读请求体），脚本引擎的写法参照了它。
- [@shine1973](https://github.com/shine1973)：提交了 DeepSeek 联网搜索和来源引用卡片的实现。
