<p align="center">
  <img src="assetsMISC/background.png" alt="Global Usage Tracker">
</p>

<div align="center">

# Global Usage Tracker

Displays total token usage & cost using Codex, Claude Code or Antigravity, haven't tested this yet on other computers so if there are any issues please let me know!

</div>

![Dashboard showing estimated cost, tokens and a daily chart by app](docs/screenshot.png)

*Screenshot uses made-up data.*

## Features

- Estimated cost and tokens for today, 7/30/90 days (or all time)
- Can view individual apps too
- Updates live while the apps work
- Custom dates too if 7/30/90 isnt what you want
- Put in what you pay a month and see how much you get out of your plan
- Can share your usage as a picture or export to a spreadsheet
- Pulls new prices when you open it
- Light/dark mode

## Run it

**Windows:** download [GlobalUsageTracker.exe](https://github.com/firleale2/GlobalUsageTracker/releases/latest/download/GlobalUsageTracker.exe) and double-click it.

It opens in its own Edge or Chrome window on Windows, and in your default browser elsewhere. It stops about 30 seconds after you close it.

<sub>Mac, Linux or running from source: get [Node.js 24+](https://nodejs.org), then run `npm start` (or `npm run demo` for made-up data).</sub>

## Misc

Everything stays on your computer. The page is served only to your own machine, and the app only goes online to check GitHub for a new version and new prices.

In regards to pricing, I'll try to keep it updated as major models release, but slight delays are possible. Create an issue if I'm late


## Development

```sh
npm test
```

`server.mjs` is the server, `sources/` has one reader per app, and `public/index.html` is the page. To support another app, add a reader and list it in `SOURCES`.

Not affiliated with OpenAI, Anthropic or Google.

## License

[MIT](LICENSE)
