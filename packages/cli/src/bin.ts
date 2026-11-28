#!/usr/bin/env bun
import { main } from './program.ts';

process.exitCode = await main(process.argv.slice(2));
