/** Groups modules that can reach each other through local source dependencies. */
export function dependencyCycles(files, edges, includeTypes = false) {
  const graph = new Map(Array.from(files, (file) => [file, new Set()]));
  for (const { from, to, kind, resolution } of edges) {
    if (resolution === "local" && (includeTypes || kind !== "type")) graph.get(from).add(to);
  }

  const visited = new Map();
  const active = new Set();
  const stack = [];
  const groups = [];

  // Tarjan's algorithm finds the strongly connected components in one traversal.
  function visit(file) {
    const index = visited.size;
    const state = { index, low: index };
    visited.set(file, state);
    active.add(file);
    stack.push(file);
    for (const next of graph.get(file)) {
      const neighbor = visited.get(next);
      if (neighbor === undefined) {
        visit(next);
        state.low = Math.min(state.low, visited.get(next).low);
      } else if (active.has(next)) {
        state.low = Math.min(state.low, neighbor.index);
      }
    }
    if (state.low !== index) return;

    const component = [];
    let member;
    do {
      member = stack.pop();
      active.delete(member);
      component.push(member);
    } while (member !== file);
    if (component.length > 1 || graph.get(file).has(file)) groups.push(component.sort());
  }

  for (const file of files) {
    if (!visited.has(file)) visit(file);
  }
  return groups.sort((left, right) => left[0].localeCompare(right[0]));
}
