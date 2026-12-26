export type AstNode = Record<string, unknown>;

export function isNode(v: unknown): v is AstNode {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Visits every object below root, parents first. Iterative, so a deeply nested
 * query cannot overflow the stack. Return false to skip the children.
 */
export function walk(root: unknown, visit: (node: AstNode) => boolean | void): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
    } else if (isNode(value)) {
      if (visit(value) === false) continue;
      const children = Object.values(value);
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (typeof child === 'object' && child !== null) stack.push(child);
      }
    }
  }
}
