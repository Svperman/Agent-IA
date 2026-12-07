// Plug-in Calcul : évalue une expression mathématique sans exécuter de code
// arbitraire (seuls les nombres, opérateurs et fonctions de la liste passent).
const FUNCTIONS = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  ln: Math.log, log: Math.log10, log2: Math.log2, exp: Math.exp, min: Math.min, max: Math.max,
};
const CONSTANTS = { pi: Math.PI, e: Math.E };

function evaluate(expression) {
  const tokens = String(expression).replace(/,/g, ".").replace(/×/g, "*").replace(/÷/g, "/")
    .match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|[a-z]+\d*|[-+*/^%(),;]|\S/gi) || [];
  let index = 0;
  const peek = () => tokens[index];
  const take = (expected) => {
    const token = tokens[index++];
    if (expected && token !== expected) throw new Error(`« ${expected} » attendu.`);
    return token;
  };
  function primary() {
    const token = take();
    if (token === undefined) throw new Error("Expression incomplète.");
    if (/^\d/.test(token)) return Number(token);
    if (token === "(") { const value = sum(); take(")"); return value; }
    if (token === "-") return -power();
    if (token === "+") return power();
    const name = token.toLowerCase();
    if (name in CONSTANTS) return CONSTANTS[name];
    if (name in FUNCTIONS) {
      take("(");
      const args = [sum()];
      while (peek() === ";" || peek() === ",") { take(); args.push(sum()); }
      take(")");
      return FUNCTIONS[name](...args);
    }
    throw new Error(`Symbole inconnu : ${token}`);
  }
  function power() {
    const base = primary();
    if (peek() === "^") { take(); return base ** power(); }
    return base;
  }
  function product() {
    let value = power();
    while (["*", "/", "%"].includes(peek())) {
      const op = take();
      const right = power();
      value = op === "*" ? value * right : op === "/" ? value / right : value % right;
    }
    return value;
  }
  function sum() {
    let value = product();
    while (["+", "-"].includes(peek())) {
      const op = take();
      const right = product();
      value = op === "+" ? value + right : value - right;
    }
    return value;
  }
  const result = sum();
  if (index < tokens.length) throw new Error(`Symbole inattendu : ${tokens[index]}`);
  return result;
}

module.exports = {
  id: "calcul",
  name: "Calcul",
  icon: "∑",
  description: "Calculs exacts : + - * / ^ %, parenthèses, sqrt, sin, cos, ln, log, pi…",
  evaluate,
  tools: [
    {
      name: "calculer",
      description: "Calcule une expression mathématique (ex. « (12,5*3)^2 / sqrt(2) »). À utiliser plutôt que calculer de tête.",
      parameters: {
        type: "object",
        properties: { expression: { type: "string" } },
        required: ["expression"],
      },
      run({ expression }) {
        if (typeof expression !== "string" || expression.length > 500) return { error: "Expression invalide." };
        try {
          const value = evaluate(expression);
          if (!Number.isFinite(value)) return { error: "Le résultat n’est pas un nombre fini." };
          return { output: `${expression} = ${Number(value.toPrecision(15))}` };
        } catch (error) {
          return { error: error.message };
        }
      },
    },
  ],
};
