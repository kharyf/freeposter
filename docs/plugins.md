# Plugins

A plugin adds another way to post. It's a separate program on the same computer: FreePoster runs it for each post and reads
its answer. FreePoster never loads a plugin's code, and a plugin never gets FreePoster's database or account tokens. It
does run with your user account, so add only plugins you trust.

Add one in **Setup → Plugins** by its folder. Then turn it on for a campaign, on the campaign's card, and tick the platforms
it should post to. Posts of other campaigns, and of the platforms left unticked, keep using the platforms' official APIs.

If a campaign's plugin is off, removed or broken, its posts fail and say why. They're never sent through the API instead.

## The manifest

The plugin's folder holds `freeposter-plugin.json`:

```json
{
  "manifest": 1,
  "id": "my-poster",
  "name": "My Poster",
  "version": "1.0.0",
  "description": "One sentence about how it posts.",
  "entry": "src/cli.ts",
  "posting": {
    "platforms": {
      "tiktok": { "photos": true, "sound": true, "maxHashtags": 5 },
      "instagram": {}
    }
  }
}
```

| Key | Meaning |
|---|---|
| `manifest` | Always `1`: the version of this contract |
| `id` | Small letters, digits and dashes. Never change it: campaigns and posts remember it |
| `entry` | A `.ts`, `.js` or `.mjs` file inside the folder, run with Node (24 or newer) from the plugin's folder |
| `posting.platforms` | Every platform it posts to: `tiktok`, `instagram`, `facebook`, `x`, `youtube`. Each takes videos |
| `photos` | It also takes photo posts there |
| `sound` | It can add a sound from the TikTok account's Favorites, by its title (TikTok only) |
| `maxHashtags` | Only this many hashtags survive there: FreePoster leaves the rest off. Leave it out for no limit |

FreePoster reads the file again each time, so an updated plugin needs nothing done in FreePoster.

## Commands

Print one JSON object as the **last line of stdout**. Anything else you print should go to stderr.

### `post`

```
<entry> post <file…> --platform=tiktok --account=@name --caption=… --visibility=public|friends|private
        [--no-comments] [--sound=title] --ref=freeposter-job-12 --json
```

One video, or a photo post's images in order. FreePoster runs one post at a time per plugin.

```json
{ "outcome": "posted", "jobId": "a1b2", "url": "https://…", "urlError": null, "error": null, "retryable": false, "blockingJobId": null }
```

| `outcome` | What FreePoster does |
|---|---|
| `posted` | Marks it published, with `url`; without one it shows `urlError` |
| `failed` | Tries again later if `retryable` is true, else fails it with `error` |
| `unknown` | It may have gone out. Fails it and asks the user to look; never tries again by itself |
| `paused` | Something has to be settled first. Asks again in 5 minutes |
| `rejected`, `unsupported` | Fails it with `error` |

**`--ref` is what stops double posts.** Record it before posting. When the same ref comes again, answer with what happened, or
try again only if the post was certainly never sent. FreePoster asks again after a crash, after 20 minutes without an answer
(it doesn't stop your program), and when the user presses Retry.

### `check`

`<entry> check --json` says whether it could post right now. Setup shows the answer. It has 60 seconds.

```json
{ "ok": false, "checks": [{ "level": "fail", "text": "No phone connected over USB" }, { "level": "ok", "text": "ffprobe" }] }
```

`level` is `ok`, `warn` or `fail`.
