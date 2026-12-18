import {
  parseWorkflow,
  convertWorkflowTemplate
} from "https://esm.sh/@actions/workflow-parser";
import * as core from "https://esm.sh/@actions/core";

// ---------------------------------------------------------------------------
// Minimal YAML env-block extractor
// ---------------------------------------------------------------------------
function extractEnvFromYaml(yaml) {
  const jobEnv = {};
  const lines = yaml.split("\n");
  let inJobEnv = false;
  let jobEnvIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;

    if (trimmed.startsWith("env:") && indent <= 6 && !inJobEnv) {
      inJobEnv = true;
      jobEnvIndent = indent;
      continue;
    }

    if (inJobEnv) {
      if (trimmed && indent <= jobEnvIndent) {
        inJobEnv = false;
        continue;
      }
      const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*['"]?(.*?)['"]?\s*$/);
      if (m) jobEnv[m[1]] = m[2];
    }
  }

  return jobEnv;
}

// ---------------------------------------------------------------------------
// Shell Simulation - Now returns captured output lines
// ---------------------------------------------------------------------------
function makeShell(getEnv) {
  const interpolate = (str, env) =>
    str
      .replace(/\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, k) => env[k] ?? "")
      .replace(/\$([a-zA-Z_][a-zA-Z0-9_]*)/g,     (_, k) => env[k] ?? "");

  const unquote = (s) => {
    if ((s.startsWith('"') && s.endsWith('"')) ||
        (s.startsWith("'") && s.endsWith("'")))
      return s.slice(1, -1);
    return s;
  };

  return {
    async run(script, env = {}) {
      const shellEnv = { ...getEnv(), ...env };
      const lines = script.split("\n").map(l => l.trim()).filter(Boolean);
      const outputLog = [];

      for (const raw of lines) {
        const line = interpolate(raw, shellEnv);

        const assignMatch = line.match(/^(?:export\s+)?([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/);
        if (assignMatch) {
          shellEnv[assignMatch[1]] = unquote(assignMatch[2]);
          continue;
        }

        if (line.startsWith("echo ") || line === "echo") {
          const msg = line.slice(5);
          const output = unquote(msg);
          console.log(`%c[SHELL] %c${output}`, "color: #4caf50", "color: white");
          outputLog.push(output); // Capture output
          continue;
        }

        console.log(`%c[EXEC]  %c${line}`, "color: orange", "color: white");
        outputLog.push(`exec: ${line}`); // Capture execution command
      }
      return outputLog;
    }
  };
}

// ---------------------------------------------------------------------------
// GHExpressionEvaluator
// ---------------------------------------------------------------------------
class GHExpressionEvaluator {
  evaluate(expr, ctx = {}) {
    if (!expr && expr !== 0) return true;
    const clean = String(expr)
      .replace(/^\s*\$\{\{\s*/, "")
      .replace(/\s*\}\}\s*$/, "")
      .trim();
    if (!clean) return true;
    try {
      return this._eval(clean, ctx);
    } catch (e) {
      console.error(`[GHExpressionEvaluator] Error evaluating "${clean}": ${e.message}`);
      return false;
    }
  }

  _tokenize(src) {
    const tokens = [];
    let i = 0;
    while (i < src.length) {
      if (/\s/.test(src[i])) { i++; continue; }
      if (src[i] === "'") {
        let s = ""; i++;
        while (i < src.length) {
          if (src[i] === "'" && src[i + 1] === "'") { s += "'"; i += 2; }
          else if (src[i] === "'") { i++; break; }
          else s += src[i++];
        }
        tokens.push({ type: "string", value: s }); continue;
      }
      if (/[0-9]/.test(src[i]) || (src[i] === "-" && /[0-9]/.test(src[i + 1]))) {
        let n = ""; if (src[i] === "-") n += src[i++];
        while (i < src.length && /[0-9.]/.test(src[i])) n += src[i++];
        tokens.push({ type: "number", value: Number(n) }); continue;
      }
      const two = src.slice(i, i + 2);
      if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) {
        tokens.push({ type: "op", value: two }); i += 2; continue;
      }
      if (src[i] === "!")  { tokens.push({ type: "bang",     value: "!" });  i++; continue; }
      if (src[i] === ".")  { tokens.push({ type: "dot",      value: "." });  i++; continue; }
      if (src[i] === "(")  { tokens.push({ type: "lparen",   value: "(" });  i++; continue; }
      if (src[i] === ")")  { tokens.push({ type: "rparen",   value: ")" });  i++; continue; }
      if (src[i] === "[")  { tokens.push({ type: "lbracket", value: "[" });  i++; continue; }
      if (src[i] === "]")  { tokens.push({ type: "rbracket", value: "]" });  i++; continue; }
      if (src[i] === ",")  { tokens.push({ type: "comma",    value: "," });  i++; continue; }
      if ("<>".includes(src[i])) { tokens.push({ type: "op", value: src[i] }); i++; continue; }
      if (/[a-zA-Z_$]/.test(src[i])) {
        let id = ""; while (i < src.length && /[a-zA-Z0-9_$-]/.test(src[i])) id += src[i++];
        if (id === "true")  { tokens.push({ type: "bool", value: true });  continue; }
        if (id === "false") { tokens.push({ type: "bool", value: false }); continue; }
        if (id === "null")  { tokens.push({ type: "null", value: null });  continue; }
        tokens.push({ type: "ident", value: id }); continue;
      }
      i++;
    }
    tokens.push({ type: "eof" });
    return tokens;
  }

  _eval(src, ctx) {
    const tokens = this._tokenize(src);
    let pos = 0;
    const peek   = ()   => tokens[pos];
    const consume = ()   => tokens[pos++];
    const expect = (t)   => { if (peek().type !== t) throw new Error(`Expected ${t}, got ${peek().type}`); return consume(); };

    let parseExpr;
    const parsePrimary = () => {
      const t = peek();
      if (t.type === "lparen")  { consume(); const v = parseExpr(); expect("rparen"); return v; }
      if (t.type === "bang")    { consume(); return !parsePrimary(); }
      if (t.type === "string")  { consume(); return t.value; }
      if (t.type === "number")  { consume(); return t.value; }
      if (t.type === "bool")    { consume(); return t.value; }
      if (t.type === "null")    { consume(); return null; }
      if (t.type === "ident") {
        consume(); const parts = [t.value];
        while (peek().type === "dot" || peek().type === "lbracket") {
          if (peek().type === "dot") { consume(); const p = expect("ident"); parts.push(p.value); }
          else { consume(); const inner = consume(); parts.push(inner.value); expect("rbracket"); }
        }
        if (peek().type === "lparen") {
          consume(); const args = [];
          while (peek().type !== "rparen" && peek().type !== "eof") {
            args.push(parseExpr()); if (peek().type === "comma") consume();
          }
          expect("rparen"); return this._callBuiltin(parts[0].toLowerCase(), args);
        }
        let cur = ctx;
        for (const p of parts) {
          if (cur == null) return "";
          const lo = p.toLowerCase();
          cur = (lo in cur ? cur[lo] : (p in cur ? cur[p] : undefined));
        }
        return cur === undefined ? "" : cur;
      }
      return "";
    };

    const parseComparison = () => {
      let left = parsePrimary();
      while (peek().type === "op" && ["==","!=","<",">","<=",">="].includes(peek().value)) {
        const op = consume().value;
        const right = parsePrimary();
        const l = typeof left  === "string" ? left.toLowerCase()  : left;
        const r = typeof right === "string" ? right.toLowerCase() : right;
        switch (op) {
          case "==": left = (l == r);  break;
          case "!=": left = (l != r);  break;
          case "<":  left = (l <  r);  break;
          case ">":  left = (l >  r);  break;
          case "<=": left = (l <= r);  break;
          case ">=": left = (l >= r);  break;
        }
      }
      return left;
    };

    parseExpr = () => {
      let left = parseComparison();
      while (peek().type === "op" && (peek().value === "&&" || peek().value === "||")) {
        const op = consume().value;
        const right = parseComparison();
        left = op === "&&" ? (left && right) : (left || right);
      }
      return left;
    };
    return parseExpr();
  }

  _callBuiltin(name, args) {
    switch (name) {
      case "success":   return true;
      case "failure":   return false;
      case "always":    return true;
      case "cancelled": return false;
      case "contains":
        return String(args[0] ?? "").toLowerCase().includes(String(args[1] ?? "").toLowerCase());
      case "format": {
        let s = String(args[0] ?? "");
        for (let i = 1; i < args.length; i++)
          s = s.replace(new RegExp(`\\{${i - 1}\\}`, "g"), String(args[i] ?? ""));
        return s;
      }
      case "tojson":  return JSON.stringify(args[0] ?? null, null, 2);
      default: return false;
    }
  }
}

// ---------------------------------------------------------------------------
// WorkflowRunner
// ---------------------------------------------------------------------------
class WorkflowRunner {
  constructor() {
    this.env          = {};
    this.stepsContext = {};
    this.evaluator    = new GHExpressionEvaluator();
    this.shell        = makeShell(() => this.env);
    this.trace = {
      info:    (m) => console.log(`[TRACE] ${m}`),
      error:   (m) => console.error(`[TRACE] ${m}`),
      verbose: (_) => {}
    };
  }

  _buildExprContext() {
    return { env: this.env, steps: this.stepsContext };
  }

  _extractIfExpr(stepIf) {
    if (stepIf === null || stepIf === undefined) return null;
    if (typeof stepIf === "string") return stepIf;
    if (typeof stepIf === "object") {
      for (const k of ["expr", "value", "expression"]) {
        if (typeof stepIf[k] === "string") return stepIf[k];
      }
    }
    return String(stepIf);
  }

  _unwrapVal(v) {
    if (v === null || v === undefined) return "";
    if (typeof v !== "object") return String(v);
    for (const k of ["value", "expr", "Value", "literal"]) {
      if (k in v && v[k] !== null && v[k] !== undefined && typeof v[k] !== "object")
        return String(v[k]);
    }
    return "";
  }

  _mapEnv(envObj) {
    if (!envObj) return {};
    if (Array.isArray(envObj.map)) {
      return envObj.map.reduce((acc, item) => {
        if (item?.Key != null) acc[item.Key] = this._unwrapVal(item.Value);
        return acc;
      }, {});
    }
    return {};
  }

  async runWorkflow(yamlContent) {
    console.log("Starting Workflow Simulation… ");

    const result   = parseWorkflow({ name: "wf.yml", content: yamlContent }, this.trace);
    const template = await convertWorkflowTemplate(result.context, result.value);
    const yamlEnv  = extractEnvFromYaml(yamlContent);

    const workflowResults = { status: "success", jobs: [] };

    for (const job of (template.jobs ?? [])) {
      this.env = { ...this.env, ...yamlEnv, ...this._mapEnv(job.env) };
      const jobResult = { id: job.id, steps: [] };

      for (const step of (job.steps ?? [])) {
        const stepName = step.name ?? step.id ?? step.run ?? "(unnamed step)";
        const ifExpr = this._extractIfExpr(step.if);

        if (ifExpr !== null) {
          const allowed = this.evaluator.evaluate(ifExpr, this._buildExprContext());
          if (!allowed) {
            jobResult.steps.push({ name: stepName, outcome: "skipped" });
            continue;
          }
        }

        let outcome = "success";
        let outputs = []; // Array to hold string outputs from the shell

        try {
          if (step.env) this.env = { ...this.env, ...this._mapEnv(step.env) };

          if (step.run) {
            const script = typeof step.run === "string" ? step.run :
                          step.run?.value ?? step.run?.expr ?? step.run?.toString?.() ?? "";
            
            // Capture returned lines from the shell
            outputs = await this.shell.run(script, this._mapEnv(step.env));
          }

          if (step.id) {
            this.stepsContext[step.id] = { outputs: {}, outcome: "success", conclusion: "success" };
          }
        } catch (err) {
          outcome = "failure";
          if (step.id) this.stepsContext[step.id] = { outputs: {}, outcome: "failure", conclusion: "failure" };
          if (!step.continueOnError) {
            workflowResults.status = "failure";
            jobResult.steps.push({ name: stepName, outcome, outputs });
            workflowResults.jobs.push(jobResult);
            throw err;
          }
        }

        jobResult.steps.push({ name: stepName, outcome, outputs });
      }
      workflowResults.jobs.push(jobResult);
    }

    console.log(" %cFinal workflow result:", "font-weight:bold");
    console.log(JSON.stringify(workflowResults, null, 2));

    return workflowResults;
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
const runner = new WorkflowRunner();

const sampleYaml = `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      GREETING: 'Hello World'
    steps:
      - name: Greet
        id: greeter
        run: echo $GREETING
      - name: Conditional Step
        if: \${{ steps.greeter.outcome == 'success' }}
        run: echo "The previous step worked!"
      - name: Always runs
        if: \${{ always() }}
        run: echo "Always!"
      - name: Should be skipped
        if: \${{ steps.greeter.outcome == 'failure' }}
        run: echo "This should NOT run"
      - name: Contains check (skipped)
        if: \${{ contains('hello44 world', 'worl44d') }}
        run: echo "Contains matched (skipped)"
      - name: Contains check (skipped)
        if: \${{ contains('hello world', 'world') }}
        run: echo "Contains matched ("used")"        
`;

const sampleYaml2 = `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      GREETING: 'Hello World'
    steps:
      - name: Greet
        id: greeter
        run: |
          echo $GREETING
          echo "Second line of output"
      - name: Conditional Step
        if: \${{ always() }}
        run: echo "This ran after the greeting."
`;

runner.runWorkflow(sampleYaml).catch(err => console.error("Workflow failed:", err));
