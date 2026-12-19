// Company settings control fields for new timer entries. Disabled fields are
// cleared before persistence or queueing, including stale saved selections.
export function normalizeSelection(selection={},settings={}) {
  const positiveId = v => Number.isSafeInteger(Number(v)) && Number(v)>0 ? Number(v) : null;
  return {
    clientId: positiveId(selection.clientId),
    taskId: settings.task_selection_enabled === true ? positiveId(selection.taskId) : null,
    note: settings.work_notes_enabled === true ? String(selection.note ?? '').trim().slice(0,200) : '',
  };
}

export function validSelection(selection,settings,projects,tasks) {
  const s=normalizeSelection(selection,settings);
  if(!projects.some(p=>p.id===s.clientId && p.active))return false;
  if(settings.task_selection_enabled===true)
    return tasks.some(t=>t.id===s.taskId && t.active && (t.client_id===null || t.client_id===s.clientId));
  return true;
}
