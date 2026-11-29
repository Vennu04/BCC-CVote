// "A" -> "Group A"; a knockout stage ("Semi-final") is shown as it is. Group
// names are always capitals and stage names never are (backend rule).
export const isStage = (g) => !!g && g !== g.toUpperCase();
export const groupLabel = (g) => (!g ? "No group" : isStage(g) ? g : `Group ${g}`);
