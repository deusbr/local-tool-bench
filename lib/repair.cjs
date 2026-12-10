'use strict';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Strips `<think>...</think>` / `<thought>...</thought>` blocks, including orphan
 * leading closing tags produced when chat templates prefill `<think>` in the prompt.
 * @param {string} text
 * @returns {string}
 */
function stripThinkBlocks(text) {
  let out = String(text ?? '').replace(/<(think|thought)>[\s\S]*?<\/\1>/gi, '');
  if (!/<(?:think|thought)>/i.test(out) && /<\/(?:think|thought)>/i.test(out)) {
    out = out.replace(/^[\s\S]*?<\/(?:think|thought)>/i, '');
  }
  return out.trim();
}

/**
 * Strips trailing commas before `}` or `]` outside JSON string literals.
 * @param {string} input
 * @returns {string}
 */
function stripTrailingCommasOutsideStrings(input) {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j += 1;
      if (input[j] === '}' || input[j] === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/**
 * Scans balanced top-level `{...}` JSON object slices outside string literals.
 * @param {string} text
 * @returns {string[]}
 */
function extractBalancedObjects(text) {
  const results = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return results;
}

/**
 * Parses a candidate JSON string, tolerating trailing commas outside strings
 * and up to 2 levels of double-encoded JSON strings.
 * @param {string} candidate
 * @returns {{ ok: boolean, value?: any, repaired: boolean }}
 */
function parseFlexibleJson(candidate) {
  let current = candidate;
  let repaired = false;

  for (let depth = 0; depth < 3; depth += 1) {
    let parsed;
    let didParse = false;
    try {
      parsed = JSON.parse(current);
      didParse = true;
    } catch {
      const cleaned = stripTrailingCommasOutsideStrings(current);
      if (cleaned !== current) {
        try {
          parsed = JSON.parse(cleaned);
          didParse = true;
          repaired = true;
        } catch {}
      }
    }

    if (!didParse) {
      return { ok: false, repaired: false };
    }

    if (typeof parsed === 'string') {
      const inner = parsed.trim();
      if ((inner.startsWith('{') || inner.startsWith('[')) && depth < 2) {
        current = inner;
        repaired = true;
        continue;
      }
    }

    return { ok: true, value: parsed, repaired };
  }

  return { ok: false, repaired: false };
}

/**
 * Extracts a JSON object from raw model output (handles `<think>`/`<thought>` blocks,
 * `<tool_call>` tags, markdown fences, double-encoded strings, trailing commas outside
 * strings, and leading/trailing chatter).
 * @param {unknown} raw
 * @returns {{ value: any, extracted: boolean, error?: string }}
 */
function extractJsonCandidate(raw) {
  if (raw && typeof raw === 'object') {
    return { value: raw, extracted: false };
  }
  const text = String(raw ?? '').trim();
  if (!text) return { value: null, extracted: false, error: 'Empty tool arguments' };

  const withoutThink = stripThinkBlocks(text);
  const hasThinkTags = /<\/?(?:think|thought)>/i.test(text);
  const searchSpace = withoutThink || text;
  const candidates = [];

  if (!hasThinkTags) {
    candidates.push(text);
  }
  if (withoutThink && withoutThink !== text) {
    candidates.push(withoutThink);
  }

  const tagRegex = /<(?:tool_call|function_call)>\s*([\s\S]*?)\s*<\/(?:tool_call|function_call)>/gi;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(searchSpace)) !== null) {
    if (tagMatch[1]?.trim()) candidates.push(tagMatch[1].trim());
  }

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch;
  while ((fenceMatch = fenceRegex.exec(searchSpace)) !== null) {
    if (fenceMatch[1]?.trim()) candidates.push(fenceMatch[1].trim());
  }

  for (const objSlice of extractBalancedObjects(searchSpace)) {
    candidates.push(objSlice);
  }

  if (hasThinkTags) {
    candidates.push(text);
  }

  const seen = new Set();
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);

    const parsed = parseFlexibleJson(candidate);
    if (parsed.ok) {
      return {
        value: parsed.value,
        extracted: i > 0 || hasThinkTags || parsed.repaired
      };
    }
  }

  return { value: null, extracted: false, error: 'Unable to parse JSON object from tool arguments' };
}

function normalizeParsedToolObject(obj, allowedSet, source, allowOmittedArgs) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const fnName = obj.name || obj.function?.name || obj.tool || obj.tool_name || null;
  if (typeof fnName !== 'string' || !fnName.trim()) return null;
  const trimmedName = fnName.trim();

  if (allowedSet && !allowedSet.has(trimmedName)) return null;

  let args =
    obj.arguments !== undefined
      ? obj.arguments
      : obj.function?.arguments !== undefined
        ? obj.function.arguments
        : obj.parameters !== undefined
          ? obj.parameters
          : obj.args !== undefined
            ? obj.args
            : undefined;

  if (args === undefined) {
    if (!allowOmittedArgs) return null;
    args = {};
  }

  return {
    name: trimmedName,
    arguments: args,
    source
  };
}

function collectCallsFromValue(val, allowedSet, source, allowOmittedArgs, out) {
  if (Array.isArray(val)) {
    for (const item of val) {
      const normalized = normalizeParsedToolObject(item, allowedSet, source, allowOmittedArgs);
      if (normalized) out.push(normalized);
    }
    return;
  }
  const normalized = normalizeParsedToolObject(val, allowedSet, source, allowOmittedArgs);
  if (normalized) out.push(normalized);
}

/**
 * Recovers one or more tool calls (`{ name, arguments }`) from assistant text output
 * when a local model emits `<tool_call>...</tool_call>` blocks or JSON instead of structured `tool_calls`.
 * @param {unknown} content
 * @param {Set<string>|string[]|null} allowedTools
 * @returns {Array<{ name: string, arguments: any, source: string }>}
 */
function extractToolCallsFromText(content, allowedTools = null) {
  if (typeof content !== 'string' || !content.trim()) return [];
  const cleaned = stripThinkBlocks(content);
  if (!cleaned) return [];

  const allowedSet = allowedTools
    ? (allowedTools instanceof Set ? allowedTools : new Set(allowedTools))
    : null;

  const xmlCalls = [];
  const tagRegex = /<(?:tool_call|function_call)>\s*([\s\S]*?)\s*<\/(?:tool_call|function_call)>/gi;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(cleaned)) !== null) {
    const inner = tagMatch[1]?.trim();
    if (!inner) continue;
    const parsed = extractJsonCandidate(inner);
    if (parsed.value && typeof parsed.value === 'object') {
      collectCallsFromValue(parsed.value, allowedSet, 'xml_tool_call', true, xmlCalls);
    }
  }
  if (xmlCalls.length > 0) {
    return xmlCalls;
  }

  const textCalls = [];
  const candidates = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch;
  while ((fenceMatch = fenceRegex.exec(cleaned)) !== null) {
    if (fenceMatch[1]?.trim()) candidates.push(fenceMatch[1].trim());
  }
  for (const slice of extractBalancedObjects(cleaned)) {
    candidates.push(slice);
  }
  if (candidates.length === 0) {
    candidates.push(cleaned);
  }

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const parsed = parseFlexibleJson(candidate);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      collectCallsFromValue(parsed.value, allowedSet, 'text_json', false, textCalls);
    }
  }

  return textCalls;
}

/**
 * Recovers the first tool call object (`{ name, arguments }`) from assistant text output.
 * @param {unknown} content
 * @param {Set<string>|string[]|null} allowedTools
 * @returns {{ name: string, arguments: any, source: string } | null}
 */
function extractToolCallFromText(content, allowedTools = null) {
  const calls = extractToolCallsFromText(content, allowedTools);
  return calls.length > 0 ? calls[0] : null;
}

function normalizeSchemaTypes(typeSpec) {
  if (!typeSpec) return [];
  return Array.isArray(typeSpec) ? typeSpec : [typeSpec];
}

function defineOwnField(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function cloneJsonValue(val) {
  if (Array.isArray(val)) {
    return val.map(cloneJsonValue);
  }
  if (val && typeof val === 'object') {
    const copy = {};
    for (const [k, v] of Object.entries(val)) {
      defineOwnField(copy, k, cloneJsonValue(v));
    }
    return copy;
  }
  return val;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function matchesSingleType(val, expectedType) {
  if (!expectedType) return true;
  if (expectedType === 'null') return val === null;
  if (expectedType === 'array') return Array.isArray(val);
  if (expectedType === 'integer') return Number.isInteger(val);
  if (expectedType === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (expectedType === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
  return typeof val === expectedType;
}

function matchesType(val, typeSpec) {
  const types = normalizeSchemaTypes(typeSpec);
  if (types.length === 0) return true;
  return types.some((t) => matchesSingleType(val, t));
}

function coerceValue(val, typeSpec) {
  const types = normalizeSchemaTypes(typeSpec);
  if (types.length === 0 || matchesType(val, types)) {
    return { value: val, coerced: false, targetType: null };
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();

    if (types.includes('null') && (trimmed === '' || trimmed.toLowerCase() === 'null')) {
      return { value: null, coerced: true, targetType: 'null' };
    }

    if (types.includes('integer') && /^-?\d+(?:\.0+)?$/.test(trimmed)) {
      const parsedInt = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsedInt)) {
        return { value: parsedInt, coerced: true, targetType: 'integer' };
      }
    }

    if (types.includes('number') && trimmed !== '' && !Number.isNaN(Number(trimmed))) {
      const parsedNum = Number(trimmed);
      if (Number.isFinite(parsedNum)) {
        return { value: parsedNum, coerced: true, targetType: 'number' };
      }
    }

    if (types.includes('boolean')) {
      const lower = trimmed.toLowerCase();
      if (lower === 'true') return { value: true, coerced: true, targetType: 'boolean' };
      if (lower === 'false') return { value: false, coerced: true, targetType: 'boolean' };
    }

    if (types.includes('array') && trimmed.startsWith('[')) {
      try {
        const parsedArr = JSON.parse(stripTrailingCommasOutsideStrings(trimmed));
        if (Array.isArray(parsedArr)) {
          return { value: parsedArr, coerced: true, targetType: 'array' };
        }
      } catch {}
    }

    if (types.includes('object') && trimmed.startsWith('{')) {
      try {
        const parsedObj = JSON.parse(stripTrailingCommasOutsideStrings(trimmed));
        if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
          return { value: parsedObj, coerced: true, targetType: 'object' };
        }
      } catch {}
    }
  }

  return { value: val, coerced: false, targetType: null };
}

function isMultipleOf(value, divisor) {
  if (typeof divisor !== 'number' || !Number.isFinite(divisor) || divisor <= 0) return true;
  if (Number.isInteger(value) && Number.isInteger(divisor)) {
    return value % divisor === 0;
  }
  const quotient = value / divisor;
  if (!Number.isFinite(quotient)) return false;
  return Math.abs(quotient - Math.round(quotient)) <= 1e-9;
}

function schemaAllowsNull(schema, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return false;
  seen.add(schema);
  if (schema.nullable === true) return true;
  if (normalizeSchemaTypes(schema.type).includes('null')) return true;
  if (Object.hasOwn(schema, 'const') && schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key]) && schema[key].some((branch) => schemaAllowsNull(branch, seen))) {
      return true;
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return schema.allOf.every((branch) => schemaAllowsNull(branch, seen));
  }
  return false;
}

function schemaAllowsEmptyString(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema.minLength === 0) return true;
  if (Object.hasOwn(schema, 'const') && schema.const === '') return true;
  if (Array.isArray(schema.enum) && schema.enum.includes('')) return true;
  return false;
}

function validateNumberConstraints(val, schema, label, errors) {
  if (typeof schema.multipleOf === 'number' && !isMultipleOf(val, schema.multipleOf)) {
    errors.push(`${label} (${val}) must be a multipleOf ${schema.multipleOf}`);
  }
  if (typeof schema.minimum === 'number') {
    if (schema.exclusiveMinimum === true) {
      if (!(val > schema.minimum)) errors.push(`${label} (${val}) must be > ${schema.minimum}`);
    } else if (!(val >= schema.minimum)) {
      errors.push(`${label} (${val}) must be >= ${schema.minimum}`);
    }
  }
  if (typeof schema.exclusiveMinimum === 'number' && !(val > schema.exclusiveMinimum)) {
    errors.push(`${label} (${val}) must be > ${schema.exclusiveMinimum}`);
  }
  if (typeof schema.maximum === 'number') {
    if (schema.exclusiveMaximum === true) {
      if (!(val < schema.maximum)) errors.push(`${label} (${val}) must be < ${schema.maximum}`);
    } else if (!(val <= schema.maximum)) {
      errors.push(`${label} (${val}) must be <= ${schema.maximum}`);
    }
  }
  if (typeof schema.exclusiveMaximum === 'number' && !(val < schema.exclusiveMaximum)) {
    errors.push(`${label} (${val}) must be < ${schema.exclusiveMaximum}`);
  }
}

function validateStringConstraints(val, schema, label, errors) {
  const codePointLength = [...val].length;
  if (typeof schema.minLength === 'number' && codePointLength < schema.minLength) {
    errors.push(`${label} length ${codePointLength} is less than minLength ${schema.minLength}`);
  }
  if (typeof schema.maxLength === 'number' && codePointLength > schema.maxLength) {
    errors.push(`${label} length ${codePointLength} exceeds maxLength ${schema.maxLength}`);
  }
  if (typeof schema.pattern === 'string') {
    let re = null;
    try {
      re = new RegExp(schema.pattern, 'u');
    } catch {
      try {
        re = new RegExp(schema.pattern);
      } catch {
        re = null;
      }
    }
    if (re && !re.test(val)) {
      errors.push(`${label} does not match pattern /${schema.pattern}/`);
    }
  }
}

function validateArrayNode(arr, schema, path, label, ctx) {
  let currentArr = arr;
  if (Array.isArray(schema.prefixItems)) {
    currentArr = currentArr.map((item, idx) => {
      const itemPath = `${path}[${idx}]`;
      if (idx < schema.prefixItems.length) {
        return validateSchemaNode(item, schema.prefixItems[idx], itemPath, ctx);
      }
      if (schema.items !== undefined) {
        return validateSchemaNode(item, schema.items, itemPath, ctx);
      }
      return item;
    });
  } else if (Array.isArray(schema.items)) {
    currentArr = currentArr.map((item, idx) => {
      const itemPath = `${path}[${idx}]`;
      if (idx < schema.items.length) {
        return validateSchemaNode(item, schema.items[idx], itemPath, ctx);
      }
      if (schema.additionalItems !== undefined) {
        return validateSchemaNode(item, schema.additionalItems, itemPath, ctx);
      }
      return item;
    });
  } else if (schema.items !== undefined) {
    currentArr = currentArr.map((item, idx) => validateSchemaNode(item, schema.items, `${path}[${idx}]`, ctx));
  }

  if (typeof schema.minItems === 'number' && currentArr.length < schema.minItems) {
    ctx.errors.push(`${label} length ${currentArr.length} is less than minItems ${schema.minItems}`);
  }
  if (typeof schema.maxItems === 'number' && currentArr.length > schema.maxItems) {
    ctx.errors.push(`${label} length ${currentArr.length} exceeds maxItems ${schema.maxItems}`);
  }
  if (schema.uniqueItems === true) {
    for (let i = 0; i < currentArr.length; i += 1) {
      for (let j = i + 1; j < currentArr.length; j += 1) {
        if (deepEqual(currentArr[i], currentArr[j])) {
          ctx.errors.push(`${label} contains duplicate items at indices ${i} and ${j}`);
          i = currentArr.length;
          break;
        }
      }
    }
  }

  return currentArr;
}

function validateObjectNode(obj, schema, prefix, ctx) {
  const out = {};
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];

  for (const [key, value] of Object.entries(obj)) {
    const isDeclared = Object.hasOwn(props, key);
    const pathLabel = prefix ? `${prefix}.${key}` : key;
    if (UNSAFE_KEYS.has(key) && !isDeclared) {
      if (ctx.repair) {
        ctx.repairs.push(`stripped_unsafe:${pathLabel}`);
      } else {
        ctx.errors.push(`Unsafe property "${pathLabel}" is not allowed`);
      }
      continue;
    }
    if (schema.additionalProperties === false && !isDeclared) {
      if (ctx.repair) {
        ctx.repairs.push(`stripped_unknown:${pathLabel}`);
      } else {
        ctx.errors.push(`Unknown property "${pathLabel}" is not allowed`);
      }
      continue;
    }
    defineOwnField(out, key, cloneJsonValue(value));
  }

  for (const key of required) {
    const pathLabel = prefix ? `${prefix}.${key}` : key;
    const val = Object.hasOwn(out, key) ? out[key] : undefined;
    const propSchema = Object.hasOwn(props, key) ? props[key] : null;
    const missingNull = val === null && !schemaAllowsNull(propSchema);
    const missingEmpty = val === '' && !schemaAllowsEmptyString(propSchema);
    if (val === undefined || missingNull || missingEmpty) {
      ctx.errors.push(`Missing required property: ${pathLabel}`);
    }
  }

  const keyCount = Object.keys(out).length;
  const objLabel = prefix ? `Property "${prefix}"` : 'Value';
  if (typeof schema.minProperties === 'number' && keyCount < schema.minProperties) {
    ctx.errors.push(`${objLabel} has ${keyCount} properties, less than minProperties ${schema.minProperties}`);
  }
  if (typeof schema.maxProperties === 'number' && keyCount > schema.maxProperties) {
    ctx.errors.push(`${objLabel} has ${keyCount} properties, exceeds maxProperties ${schema.maxProperties}`);
  }

  for (const [key, propSchema] of Object.entries(props)) {
    if (!Object.hasOwn(out, key)) continue;
    const pathLabel = prefix ? `${prefix}.${key}` : key;
    defineOwnField(out, key, validateSchemaNode(out[key], propSchema, pathLabel, ctx));
  }

  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    for (const [key, val] of Object.entries(out)) {
      if (Object.hasOwn(props, key)) continue;
      const pathLabel = prefix ? `${prefix}.${key}` : key;
      defineOwnField(out, key, validateSchemaNode(val, schema.additionalProperties, pathLabel, ctx));
    }
  }

  return out;
}

function evaluateUnion(current, branches, kind, path, label, ctx) {
  const strictMatches = [];
  for (let i = 0; i < branches.length; i += 1) {
    const branchErrors = [];
    const candidate = cloneJsonValue(current);
    const validated = validateSchemaNode(candidate, branches[i], path, {
      repair: false,
      repairs: [],
      errors: branchErrors
    });
    if (branchErrors.length === 0) {
      strictMatches.push({ value: validated, repairs: [] });
    }
  }

  if (kind === 'anyOf' && strictMatches.length >= 1) {
    return strictMatches[0].value;
  }
  if (kind === 'oneOf') {
    if (strictMatches.length === 1) {
      return strictMatches[0].value;
    }
    if (strictMatches.length > 1) {
      ctx.errors.push(`${label} matched ${strictMatches.length} oneOf branches, expected exactly 1`);
      return current;
    }
  }

  if (!ctx.repair) {
    if (kind === 'oneOf') {
      ctx.errors.push(`${label} matched 0 oneOf branches, expected exactly 1`);
    } else {
      ctx.errors.push(`${label} did not match any branch of anyOf`);
    }
    return current;
  }

  const repairedMatches = [];
  for (let i = 0; i < branches.length; i += 1) {
    const branchErrors = [];
    const branchRepairs = [];
    const candidate = cloneJsonValue(current);
    const repairedVal = validateSchemaNode(candidate, branches[i], path, {
      repair: true,
      repairs: branchRepairs,
      errors: branchErrors
    });
    if (branchErrors.length === 0) {
      repairedMatches.push({ value: repairedVal, repairs: branchRepairs });
    }
  }

  if (kind === 'anyOf') {
    if (repairedMatches.length >= 1) {
      ctx.repairs.push(...repairedMatches[0].repairs);
      return repairedMatches[0].value;
    }
    ctx.errors.push(`${label} did not match any branch of anyOf`);
    return current;
  }

  if (repairedMatches.length === 1) {
    ctx.repairs.push(...repairedMatches[0].repairs);
    return repairedMatches[0].value;
  }
  ctx.errors.push(`${label} matched ${repairedMatches.length} oneOf branches, expected exactly 1`);
  return current;
}

function validateSchemaNode(val, schema, path, ctx) {
  if (schema === true || schema === null || schema === undefined) {
    return val;
  }
  const label = path ? `Property "${path}"` : 'Value';
  const repairPath = path || 'root';
  if (schema === false) {
    ctx.errors.push(`${label} rejected by false schema`);
    return val;
  }
  if (typeof schema !== 'object') {
    return val;
  }

  let current = val;
  let types = normalizeSchemaTypes(schema.type);
  if (schema.nullable === true && types.length > 0 && !types.includes('null')) {
    types = [...types, 'null'];
  }

  if (types.length > 0) {
    if (ctx.repair) {
      const coerced = coerceValue(current, types);
      if (coerced.coerced) {
        current = coerced.value;
        ctx.repairs.push(`coerced:${repairPath}->${coerced.targetType}`);
      }
    }
    if (!matchesType(current, types)) {
      const expectedLabel = types.join('|');
      const gotLabel = current === null ? 'null' : Array.isArray(current) ? 'array' : typeof current;
      ctx.errors.push(`${label} expected ${expectedLabel}, got ${gotLabel}`);
      return current;
    }
  } else if (schema.nullable === true && current === null && !Object.hasOwn(schema, 'const')) {
    if (!Array.isArray(schema.enum) || schema.enum.includes(null)) {
      return null;
    }
  }

  if (Object.hasOwn(schema, 'const') && !deepEqual(current, schema.const)) {
    ctx.errors.push(`${label} must equal const ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => deepEqual(current, item))) {
    if (ctx.repair && typeof current === 'string') {
      const ciMatch = schema.enum.find(
        (item) => typeof item === 'string' && item.toLowerCase() === current.toLowerCase()
      );
      if (ciMatch !== undefined) {
        current = ciMatch;
        ctx.repairs.push(`normalized_enum:${repairPath}`);
      }
    }
    if (!schema.enum.some((item) => deepEqual(current, item))) {
      ctx.errors.push(`${label} value ${JSON.stringify(current)} is not in enum [${schema.enum.join(', ')}]`);
    }
  }

  if (typeof current === 'number' && Number.isFinite(current)) {
    validateNumberConstraints(current, schema, label, ctx.errors);
  }
  if (typeof current === 'string') {
    validateStringConstraints(current, schema, label, ctx.errors);
  }
  if (Array.isArray(current)) {
    current = validateArrayNode(current, schema, path, label, ctx);
  }
  if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
    current = validateObjectNode(current, schema, path, ctx);
  }

  if (Array.isArray(schema.allOf)) {
    for (const subSchema of schema.allOf) {
      current = validateSchemaNode(current, subSchema, path, ctx);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    current = evaluateUnion(current, schema.anyOf, 'anyOf', path, label, ctx);
  }
  if (Array.isArray(schema.oneOf)) {
    current = evaluateUnion(current, schema.oneOf, 'oneOf', path, label, ctx);
  }
  if (schema.not !== undefined) {
    const notErrors = [];
    validateSchemaNode(cloneJsonValue(current), schema.not, path, {
      repair: false,
      repairs: [],
      errors: notErrors
    });
    if (notErrors.length === 0) {
      ctx.errors.push(`${label} must not match "not" schema`);
    }
  }

  return current;
}

/**
 * Validates and safely repairs tool arguments against a JSON Schema object.
 * @param {unknown} rawArgs
 * @param {Record<string, any>} schema
 */
function validateAndRepairArgs(rawArgs, schema = { type: 'object', properties: {} }) {
  const parsed = extractJsonCandidate(rawArgs);
  if (parsed.error || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return {
      ok: false,
      repaired: false,
      repairs: [],
      errors: [parsed.error || 'Tool arguments must resolve to a JSON object'],
      value: null
    };
  }

  const repairs = [];
  if (parsed.extracted) repairs.push('extracted_or_unwrapped_json');

  const errors = [];
  const out = validateSchemaNode(parsed.value, schema, '', {
    repair: true,
    repairs,
    errors
  });

  return {
    ok: errors.length === 0,
    repaired: repairs.length > 0,
    repairs,
    errors,
    value: out
  };
}

module.exports = {
  extractJsonCandidate,
  extractToolCallFromText,
  extractToolCallsFromText,
  validateAndRepairArgs
};
