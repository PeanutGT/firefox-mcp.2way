# Contributing to Firefox MCP

## Issues

Issues are tracked [on GitHub](https://github.com/PeanutGT/firefox-mcp.2way/issues). Please do not report problems with this project to Mozilla, unless they also exist in the original [firefox-mcp](https://github.com/mozilla/firefox-mcp).

## Local development

```bash
npm install
npm run build

# Run with Inspector against local build
npx @modelcontextprotocol/inspector node dist/index.js --headless --viewport 1280x720

# Or run in dev with hot reload
npm run inspector:dev
```

## Adding a tool

Tools are grouped into modules, one module per file under `src/tools/`. Each
tool file declares its own module with `defineModule`, pairing every tool
definition with its handler:

```ts
import { defineModule } from './module.js';

export const module = defineModule({
  name: 'mymodule',
  description: 'What this group of tools does.',
  // privileged: true, // only if it needs the moz build + system access
  tools: [
    [myTool, handleMyTool],
    [myOtherTool, handleMyOtherTool],
  ],
});
```

To register the module, add it to the catalog in
[`src/tools/index.ts`](src/tools/index.ts): import its `module`, add it to the
`MODULES` array, and list its name in whichever presets (`SLIM`, `BASIC`,
`DEVELOPER`, `MOZILLA`) should expose it.

## Testing

```bash
npm run test:run          # all tests once (unit + integration)
npm test                  # watch mode
```

See [docs/testing.md](docs/testing.md) for full details on running specific test suites, the e2e scenario coverage, and known issues.

## CI

GitHub Actions run the checks and all tests on Linux and Windows, for every pull request and every push to `main`. Pushes which only change the Markdown files of the root folder are skipped.

## Code of Conduct

This project follows the [Mozilla Community Participation Guidelines](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions will be dual-licensed under [MIT](LICENSE-MIT) and [Apache 2.0](LICENSE-APACHE), matching the project's license.
