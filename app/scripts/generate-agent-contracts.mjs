// Compile the real contract types; cmd() phantom values carry no runtime schema.
// Entries are keyed by the session name passed to defineSession/defineResourceSession.
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const outputPath = path.join(root, 'lib/agent/contracts.generated.ts');
const SESSION_FACTORIES = new Set(['defineSession', 'defineResourceSession']);

export function generateAgentContracts() {
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const checker = program.getTypeChecker();
  const unsupported = (reason) => ({ not: {}, description: `Unsupported for validated JSON input: ${reason}` });

  function schema(t, seen = new Set(), depth = 0) {
    if (!t || depth > 12 || seen.has(t)) return unsupported('recursive or excessive type depth');
    const f = t.flags;
    if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return unsupported(checker.typeToString(t));
    if (f & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null)) return { type: 'null' };
    if (f & ts.TypeFlags.StringLiteral) return { const: t.value };
    if (f & ts.TypeFlags.NumberLiteral) return { const: t.value };
    if (f & ts.TypeFlags.BooleanLiteral) return { const: t.intrinsicName === 'true' };
    if (f & ts.TypeFlags.String) return { type: 'string' };
    if (f & ts.TypeFlags.Number) return { type: 'number' };
    if (f & ts.TypeFlags.Boolean) return { type: 'boolean' };
    if (f & ts.TypeFlags.Never) return false;
    if (t.isUnion()) return { anyOf: t.types.map((x) => schema(x, seen, depth + 1)) };
    const next = new Set(seen);
    next.add(t);
    if (checker.isArrayType(t)) return { type: 'array', items: schema(checker.getTypeArguments(t)[0], next, depth + 1) };
    if (checker.isTupleType(t)) {
      const items = checker.getTypeArguments(t);
      return { type: 'array', prefixItems: items.map((x) => schema(x, next, depth + 1)), minItems: items.length, maxItems: items.length };
    }
    if (t.getCallSignatures().length || ['ArrayBuffer', 'Uint8Array', 'Float32Array', 'Float64Array', 'BigInt'].includes(t.symbol?.name))
      return unsupported(checker.typeToString(t));
    if (f & ts.TypeFlags.Object || t.isIntersection()) {
      const properties = {}, required = [];
      for (const p of checker.getPropertiesOfType(t)) {
        properties[p.name] = schema(checker.getTypeOfSymbol(p), next, depth + 1);
        if (!(p.flags & ts.SymbolFlags.Optional)) required.push(p.name);
      }
      const index = checker.getIndexTypeOfType(t, ts.IndexKind.String);
      return { type: 'object', properties, required, additionalProperties: index ? schema(index, next, depth + 1) : false };
    }
    return unsupported(checker.typeToString(t));
  }

  const supported = (s) => s !== false && !(s && typeof s === 'object' && ('not' in s
    || s.anyOf?.some((x) => !supported(x))
    || (s.items && !supported(s.items))
    || s.prefixItems?.some((x) => !supported(x))
    || Object.values(s.properties ?? {}).some((x) => !supported(x))
    || (typeof s.additionalProperties === 'object' && !supported(s.additionalProperties))));

  const propType = (t, k) => {
    const p = t.getProperty(k);
    return p ? checker.getTypeOfSymbol(p) : undefined;
  };
  const desc = (p) => ts.displayPartsToString(p.getDocumentationComment(checker));

  const entries = [];
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(root) || source.fileName.includes('/test/')) continue;
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && SESSION_FACTORIES.has(node.expression.text)) {
        const [name, contract] = node.arguments;
        if (name && contract && ts.isStringLiteral(name)) {
          const type = checker.getTypeAtLocation(contract);
          const stateType = propType(type, 'state'), commandsType = propType(type, 'commands'), telemetryType = propType(type, 'telemetry');
          if (stateType && commandsType && telemetryType) {
            const state = {}, telemetry = {}, commands = {};
            for (const p of stateType.getProperties()) {
              const s = schema(checker.getTypeOfSymbol(p));
              state[p.name] = { schema: s, writable: supported(s), description: desc(p) };
            }
            for (const p of telemetryType.getProperties())
              telemetry[p.name] = { schema: schema(checker.getTypeOfSymbol(p)), description: desc(p) };
            for (const p of commandsType.getProperties()) {
              const t = checker.getTypeOfSymbol(p);
              commands[p.name] = {
                argument: schema(propType(t, 'arg')),
                result: schema(propType(t, 'ret')),
                description: desc(p),
                activation: 'Invocation may acquire hardware or perform side effects; reads never activate.',
              };
            }
            entries.push({
              session: name.text,
              source: `${path.relative(root, source.fileName)}:${contract.getText(source)}`,
              state,
              telemetry,
              commands,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  entries.sort((a, b) => a.session.localeCompare(b.session));
  return '// Generated by scripts/generate-agent-contracts.mjs; do not edit.\n'
    + 'import type { AgentContractMetadata } from "./types";\n'
    + 'export const agentContracts: AgentContractMetadata[] = ' + JSON.stringify(entries, null, 2) + ';\n';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const text = generateAgentContracts();
  fs.writeFileSync(outputPath, text);
  console.log(`Generated ${(text.match(/"session":/g) ?? []).length} contract schemas`);
}
