<h1 align="center">
  <img src="docs/assets/icon.svg" width="72" height="72" alt="" align="center">&nbsp;FreePoster
</h1>

<p align="center">
  <b>Upload one vertical video. Publish it everywhere.</b><br>
  Official APIs only: no browser automation, no copy-paste.<br>
  <sub>A Loxi's Apps product · Apache 2.0</sub>
</p>

<p align="center">
  <img src="docs/assets/badges/tiktok.svg" alt="TikTok">
  <img src="docs/assets/badges/instagram.svg" alt="Instagram Reels">
  <img src="docs/assets/badges/facebook.svg" alt="Facebook Reels">
  <img src="docs/assets/badges/x.svg" alt="X">
  <img src="docs/assets/badges/youtube.svg" alt="YouTube Shorts">
</p>

<p align="center">
  <img src="docs/assets/badges/windows.svg" alt="Windows desktop app">
  <img src="docs/assets/badges/mcp.svg" alt="MCP built in">
  <img src="docs/assets/badges/node.svg" alt="Node 24+">
</p>

<img src="docs/assets/divider.svg" width="100%" height="6" alt="">

## 🔷 What it does

- Posts one vertical video (or photo carousel) to TikTok, Instagram, Facebook, X and YouTube via official APIs.
- Validates and normalizes before upload; never double-posts.
- Schedules posts and runs weekly campaigns.
- Writes captions and renders videos with AI on your own machine.
- Scores each video against your own history.
- Agents can post over MCP, but you approve everything.
- Takes plugins: separate programs that add other ways to post. See [docs/plugins.md](docs/plugins.md).

## 🔷 Get started

Download the installer from **[Releases](https://github.com/kharyf/freeposter/releases)** and run it. Setup walks you through the rest.

## 🔷 Agents

```bash
claude mcp add --transport http freeposter http://localhost:4400/mcp
```

See [docs/agents.md](docs/agents.md).

## 🔷 Run from source

Requires Node 24+ and ffmpeg.

```bash
npm install
npm start
npm test
```

## 🔷 License

[Apache 2.0](LICENSE) · Loxi's Apps
