import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const solc = require('solc');

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTRACTS_DIR = path.join(ROOT, 'contracts');
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');

function collectSolFiles(dir: string, prefix = ''): Record<string, { content: string }> {
  const acc: Record<string, { content: string }> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(acc, collectSolFiles(full, rel));
    } else if (entry.name.endsWith('.sol')) {
      acc[rel] = { content: fs.readFileSync(full, 'utf8') };
    }
  }
  return acc;
}

const sources = collectSolFiles(CONTRACTS_DIR);

const input = {
  language: 'Solidity',
  sources,
  settings: {
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    evmVersion: 'paris',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'],
      },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));

if (output.errors) {
  const fatal = output.errors.filter((e: { severity: string }) => e.severity === 'error');
  for (const err of output.errors) {
    console.error(err.formattedMessage);
  }
  if (fatal.length > 0) process.exit(1);
}

fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
for (const [fileName, fileContracts] of Object.entries<Record<string, any>>(output.contracts)) {
  for (const [contractName, data] of Object.entries<any>(fileContracts)) {
    if (!data.evm?.bytecode?.object) continue;
    const artifact = {
      contractName,
      sourceName: fileName,
      abi: data.abi,
      bytecode: `0x${data.evm.bytecode.object}`,
      deployedBytecodeBytes: data.evm.deployedBytecode.object.length / 2,
    };
    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, `${contractName}.json`),
      JSON.stringify(artifact, null, 2),
    );
    console.log(
      `Compiled ${contractName} (${fileName}) — deployed bytecode: ${artifact.deployedBytecodeBytes} bytes`,
    );
  }
}
