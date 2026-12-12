import { resolve } from 'node:path';
import { flags, input, invoke, main, required } from './cli.mjs';

await main(async () => {
  const values = flags(['input', 'output', 'executable', 'script']);
  const source = await input(values.input, 'input');
  const output = resolve(required(values.output, 'output'));
  if (source === output) throw new Error('Use a separate VSR output path');
  const executable = required(values.executable ?? process.env.MVW_VSR_EXECUTABLE, 'executable');
  const script = values.script ?? process.env.MVW_VSR_SCRIPT;
  const args = script ? [await input(script, 'script')] : [];
  args.push('--input', source, '--output', output);
  return invoke(executable, args, output, values['dry-run']);
});

