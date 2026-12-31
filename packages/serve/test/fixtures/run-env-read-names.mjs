import { relative } from "node:path";
import ts from "typescript";

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node))) {
    node = node.expression;
  }
  return node;
}

function outerExpression(node) {
  let outer = node;
  while (outer.parent && unwrap(outer.parent) === node) outer = outer.parent;
  return outer;
}

function writeOnly(node) {
  // Assignment targets may be parenthesized or asserted. Compound assignments also read their operand.
  const target = outerExpression(node);
  const parent = target.parent;
  return ts.isDeleteExpression(parent) || ts.isBinaryExpression(parent) && parent.left === target
    && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    || (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === target;
}

function bindingName(node) {
  const value = outerExpression(node);
  const parent = value.parent;
  if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent))
    && parent.initializer === value) return parent.name.getText();
}

function ownerOf(node) {
  const names = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) {
      const name = parent.name?.getText() ?? bindingName(parent);
      if (!name) continue;
      const placement = parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ? "static " : "";
      const accessor = ts.isGetAccessor(parent) ? "get " : ts.isSetAccessor(parent) ? "set " : "";
      names.unshift(placement + accessor + name);
    } else if (ts.isClassLike(parent) || ts.isObjectLiteralExpression(parent)) {
      const name = parent.name?.getText() ?? bindingName(parent);
      if (name) names.unshift(name);
    }
  }
  return names.join(".") || "<module>";
}

/** Inspect the same source set as the reachability scan, without type-checking dependencies or loading declarations. */
export function indexedEnvReads(sources, root, resolveSpec) {
  const options = {
    noResolve: true, noLib: true, types: [], allowJs: true,
    target: ts.ScriptTarget.Latest, moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (file) => sources.get(file);
  host.resolveModuleNames = (names, from) => names.map((name) => {
    const file = resolveSpec(from, name);
    return sources.has(file) ? { resolvedFileName: file } : undefined;
  });
  const checker = ts.createProgram([...sources.keys()], options, host).getTypeChecker();

  function readSymbol(symbol, seen) {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declaration = symbol?.valueDeclaration;
    if (!declaration || seen.has(declaration)) return;
    seen.add(declaration);
    if (ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
      return readLiteral(declaration.initializer, seen);
    }
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const variable = declaration.parent.parent;
      const awaited = unwrap(variable.initializer);
      if (!ts.isVariableDeclaration(variable) || !(variable.parent.flags & ts.NodeFlags.Const)
        || declaration.initializer || declaration.dotDotDotToken || !awaited || !ts.isAwaitExpression(awaited)) return;
      const call = unwrap(awaited.expression);
      const spec = call && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword
        ? call.arguments[0] : undefined;
      if (!spec || !ts.isStringLiteralLike(spec)) return;
      const imported = sources.get(resolveSpec(declaration.getSourceFile().fileName, spec.text));
      const module = imported && checker.getSymbolAtLocation(imported);
      const name = declaration.propertyName ?? declaration.name;
      if (module && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) {
        return readSymbol(checker.getExportsOfModule(module).find((entry) => entry.name === name.text), seen);
      }
    }
  }

  function readLiteral(node, seen) {
    node = unwrap(node);
    if (!node) return;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return readSymbol(checker.getSymbolAtLocation(node), seen);
  }

  const resolved = [];
  const dynamic = [];
  let writes = 0;
  for (const [path, source] of sources) {
    const file = relative(root, path);
    const visit = (node) => {
      if (ts.isElementAccessExpression(node)) {
        const receiver = unwrap(node.expression);
        const key = unwrap(node.argumentExpression);
        if (key && ts.isIdentifier(key) && (ts.isIdentifier(receiver) && receiver.text === "env"
          || ts.isPropertyAccessExpression(receiver) && receiver.name.text === "env")) {
          if (writeOnly(node)) writes++;
          else {
            const name = readLiteral(key, new Set());
            if (name !== undefined) resolved.push({ name, file });
            else {
              const owner = ownerOf(node);
              const expression = node.getText().replace(/\s+/g, " ");
              const { line } = source.getLineAndCharacterOfPosition(node.getStart());
              dynamic.push({ id: `${file} ${owner} ${expression}`, description: `${expression} (${file}:${line + 1}, ${owner})` });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { resolved, dynamic, writes };
}

/** An exact expression can occur more than once in its helper. Account for each occurrence. */
export function dynamicReadFindings(reads, dispositions) {
  const remaining = new Map([...dispositions].map(([id, count]) => [id, count]));
  const problems = [];
  for (const { id, description } of reads) {
    const count = remaining.get(id);
    if (count === 1) remaining.delete(id);
    else if (count > 1) remaining.set(id, count - 1);
    else problems.push(`unresolved ${description}`);
  }
  for (const id of remaining.keys()) problems.push(`unused disposition: ${id}`);
  return problems;
}

// Each entry pins the file, owning function, indexed expression and number of occurrences.
// The comments record where the key comes from.
export const RUN_ENV_DYNAMIC_READS = new Map([
  // Startup takes the registered SECRET_NAMES out of the process environment.
  ["serve/src/secrets.ts <module> process.env[name]", 1],
  // These accessors receive the secret name from their caller and check the held pipe values first.
  ["serve/src/secrets.ts own process.env[name]", 1],
  ["serve/src/secrets.ts handedSecret process.env[name]", 1],
  // The provider's auth callback supplies the key name.
  ["serve/src/secrets.ts authContextOf.env env[name]", 1],
  // Symbol properties carry in-process metadata, which has no environment variable name.
  ["serve/src/secrets.ts savedIn (env as { [SAVED]?: Set<string> })[SAVED]", 1],
  ["serve/src/fetch-budget.ts fetchRunOf (env as Record<symbol, unknown>)[FETCH_RUN]", 1],
  // WEB_RESULT carries the claim's result check and identity through tool environment copies. It has no process variable.
  ["serve/src/web-result.ts webResultOf (env as { [WEB_RESULT]?: WebResult })[WEB_RESULT]", 1],
  ["serve/src/chatgpt-plan-of.ts planOf (env as { [PLAN]?: PlanReader })[PLAN]", 1],
  ["serve/src/opencode-go.ts goPlanOf (env as { [GO]?: GoPlan })[GO]", 1],
  ["serve/src/claude-login.ts envAtPlace (env as Record<symbol, unknown>)[LOGIN]", 1],
  ["serve/src/claude-login.ts claudeLoginOf (env as Record<symbol, RunLogin | undefined>)[LOGIN]", 1],
  // HOST_MODEL_LOGIN carries a model login the run's host supplies (model-access.ts) to its model routes. It has no process variable.
  ["serve/src/model-access.ts hostModelLoginOf (env as Record<symbol, unknown>)[HOST_MODEL_LOGIN]", 1],
  ["serve/src/model-gateway.ts savedGatewayIn (env as Record<symbol, unknown>)[SAVED]", 1],
  ["serve/src/decisions.ts jevRunKeyOf (env as Record<symbol, unknown>)[JEV_RUN_KEY]", 1],
  ["serve/src/jev-operator.ts hostedJev (env as Bound)[BOUND]", 1],
  ["serve/src/jev-operator.ts hostDecisionCharger (env as Bound)[BOUND]", 1],
  ["serve/src/gateway-run-key.ts gatewayRunKeyOf (env as Record<symbol, unknown>)[GATEWAY_RUN_KEY]", 1],
  // Redactors enumerate the supplied environment or registered secret names.
  ["serve/src/secret-cut.ts secretCut env[name]", 1],
  ["serve/src/runner/redact.ts runnerSecrets env[name]", 1],
  ["serve/src/runner/redact.ts offeredSecrets env[name]", 1],
  ["serve/src/adapters.ts harnessLog env[name]", 1],
  // These flag and size helpers take the name from their own call sites.
  ["serve/src/env-switch.ts switchFrom env[name]", 2],
  ["serve/src/start-switches.ts startSwitches.size env[name]", 1],
  // Git's four author and committer names, read from the environment one command is given, not from the process's.
  ["serve/src/runner/operator-github.ts identityEnv env[name]", 1],
  // Origin detection and telemetry iterate their host tables.
  ["serve/src/env-switch.ts servesOthersWhy env[name]", 1],
  ["serve/src/serves-others.ts servesOthersByEnv env[name]", 1],
  ["serve/src/otel/sentry-env.ts otelEnv env[name]", 1],
  // Conformance CLI options and its Go build environment belong to its host process.
  ["computer/src/conformance/module-kit.ts requireLive env[name]", 1],
  ["computer/src/conformance/module-kit.ts requiredSecret env[name]", 1],
  ["computer/src/conformance/module-kit.ts lifetimeFromEnv env[name]", 1],
  ["computer/src/conformance/module-kit.ts kindFrom env[name]", 2],
  ["computer/src/conformance/drift-daemon.ts goEnv process.env[name]", 1],
  ["computer/src/conformance/archil.ts archilSettings env[name]", 2],
  ["computer/src/conformance/archil.ts archilSettings.read env[name]", 1],
  ["computer/src/conformance/archil-sandbox.ts mountFor env[name]", 1],
  // These helpers project an explicit caller-supplied child list, Chrome's list, or the computer provider's host list.
  ["computer/src/child-env.ts childEnv env[name]", 1],
  ["computer/src/chrome.ts findChrome env[name]", 1],
  ["serve/src/workspace/computer-providers.ts hostEnvOf env[name]", 2],
  // Browser vendor key tables describe available keys or read keys the runner provides.
  ["serve/src/tool-plane.ts browserKeysOf env[name]", 1],
  ["pi-browser/src/core/session-control.ts providerKeyValues env[name]", 1],
  ["serve/src/runner/plane-browser.ts planeBrowserKeys deps.env?.[name]", 1],
  // The gateway and provider tables select keys. The model and price names are checked by COMPUTED_READS.
  ["serve/src/run-model-key.ts serverKeyMissing env[name]", 1],
  ["serve/src/run-model-key.ts withRunModelKeyLater env[name]", 1],
  ["serve/src/model.ts configuredModels env[name]", 1],
  ["serve/src/model.ts modelSource env[name]", 1],
  ["serve/src/model.ts harnessPrice env[name]", 1],
  ["serve/src/model.ts withRequestKeys env[name]", 2],
  ["serve/src/model-form.ts modelShape env[key]", 1],
  // Login path and Cursor limit readers take the names their helper's call sites supply.
  ["serve/src/claude-login.ts absolute env[name]", 1],
  ["serve/src/harness-cursor.ts cursorLimitsOf.read env[name]", 1],
  // npm filters names already present in the installer environment.
  ["serve/src/harness-install.ts npmEnv env[name]", 2],
  // Spawn validates the caller's request against the harness's supplied environment.
  ["run-adapters-claude-agent/src/spawn.ts spawnProblem options.env[name]", 2],
  ["run-adapters-claude-agent/src/spawn.ts spawnProblem request.env[name]", 1],
  // The model/key helper accepts a name from its caller. Place offers use this lookup for provider keys.
  ["serve/src/key-meta.ts envValue env[name]", 1],
  ["serve/src/place-offers.ts placeOffers env[name]", 1],
  // The decision path reads selected provider keys and the claim's handed keys.
  ["serve/src/decisions.ts jevKey env[name]", 1],
  ["serve/src/decisions.ts decisionKeysOf env[openrouter]", 1],
  ["serve/src/decisions.ts handedKeyOf env[name]", 2],
  ["jev/src/index.ts jevProviderFromEnv.isSet env[name]", 2],
  // Faux providers select the test module from a caller-supplied setting.
  ["serve/src/decisions.ts fauxFetch env[name]", 2],
  ["serve/src/web-run.ts fetchOptions env[fauxEnv]", 1],
  // Tool catalog needs and stored key rows name the keys, rather than adding child settings.
  ["serve/src/tools.ts missingEnv env[name]", 2],
  ["serve/src/tools.ts toolsView env[name]", 1],
  ["serve/src/tool-keys-store.ts ToolKeysOverStore.view this.env[name]", 1],
  ["serve/src/tool-keys-store.ts ToolKeysOverStore.checkServer this.env[name]", 2],
  ["serve/src/tool-keys-store.ts ToolKeysOverStore.remove this.env[name]", 1],
  ["serve/src/tool-keys-store.ts ToolKeysOverStore.notServers this.env[name]", 1],
  // The kept-answer redactor walks the values already held.
  ["serve/src/kept-answers.ts Recorder.environment.all env[key]", 1],
  // Claim and run key custody reads names from revision metadata, the key registry and carried or saved rows.
  ["serve/src/run-keys.ts withCarried env[name]", 1],
  ["serve/src/run-keys.ts keysOwed env[name]", 1],
  ["serve/src/runner/claim-secrets.ts workingEnv deps.env?.[name]", 2],
  ["serve/src/runner/claim-secrets.ts savedKey deps.env?.[name]", 1],
  ["serve/src/runner/claim-secrets.ts underClaimed env[name]", 1],
  ["serve/src/runner/claim-secrets.ts withModelKeys env[name]", 1],
  ["serve/src/runner/harness-loops.ts savedNamesOver env[name]", 1],
  // Registry setup projects TOKEN_ENV and FAKE_ENV for vault access.
  ["serve/src/mcp-pin-first.ts vaultEnvOf env?.[name]", 1],
  ["serve/src/mcp-pin-first.ts vaultEnvOf env[name]", 1],
]);
