# dingtalk-archive-cli

钉钉群聊按天归档 CLI。基于 [`dws`](https://www.npmjs.com/package/dingtalk-workspace-cli)(DingTalk Workspace CLI)拉取群消息,输出每天一个 markdown,支持引用回复渲染与图片下载。

## 前置

- Node.js >= 20
- 钉钉账号(需为目标群成员)
- 首次使用扫码登录,登录态存于全局 `~/.dws`,30 天内使用一次即自动续期

## 安装

```bash
npm install
```

## 登录(首次)

```bash
npm run login        # 打开浏览器,钉钉扫码授权
npm run whoami       # 查看登录态;过期重跑 login
```

## 使用

```bash
# 单天归档(推荐配合 --download 带图片)
npm run archive -- --group "群名" --day 2026-11-23 --download

# 最近 N 天
npm run archive -- --group "群名" --days 7 --download

# 已知群 ID 时可跳过搜群
npm run archive -- --cid <openConversationId> --days 30

# 从 raw/ 重新生成 md(调整提取逻辑后,无需重新拉取)
npm run reparse
```

## 输出

按「登录人 / 群名 / 日期」组织,每个日期文件夹自包含(md + 当天图片),可直接整体交给其他项目或 agent 使用:

```
archive/
└── 邵泽林/
    └── 12月版本-买家授权联系人与企业主管理员实名-需求讨论群/
        └── 2026-11-23/
            ├── chat.md     # 当天聊天记录
            └── media/      # 当天消息里的图片/文件
raw/                        # dws 原始返回(重解析用)
```

md 内效果:

```markdown
- 15:03 **史旭红** ↩ **王鹏**: 不校验 其他证件不校验
  > 引用: 旭红姐,企业资质如果不是身份证...
- 11:21 **邵泽林**: @史旭红![图片](media/xxx.png)1、填写联系人信息...
```

## 说明

- `--group` 按群名搜索,多候选时会列出列表让你用 `--cid` 指定
- 重复运行幂等:图片已存在时跳过下载,不报错
- 消息提取逻辑集中在 `extract.mjs`,dws 响应结构变化时只改它,再跑 `npm run reparse`
- `archive/`、`raw/`、登录态均在 `.gitignore` 中,聊天内容不会进仓库
- 引用回复带 `quotedMessage` 原文;图片按 mediaId 前缀匹配下载文件并替换为本地引用
