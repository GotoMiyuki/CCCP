import { main } from './cli/main.mjs';

process.exitCode = await main(process.argv.slice(2), { legacy: true });
