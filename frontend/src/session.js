export const rolePaths = {
  student: '/student.html', student_coordinator: '/student-coordinator.html',
  faculty: '/faculty.html', academic_coordinator: '/academic-coordinator.html', hod: '/hod.html', admin: '/admin.html'
};

export function normalizePortalRole(value) {
  if (typeof value !== 'string') return null;
  const role = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return Object.hasOwn(rolePaths, role) ? role : null;
}

export function assignedRoles(user) {
  // Older API versions return a single role. An explicit empty roles list
  // still means access has not been assigned.
  const roles = user?.roles === undefined ? [user?.role] : user.roles;
  return Array.isArray(roles) ? [...new Set(roles.map(normalizePortalRole).filter(Boolean))] : [];
}

export function readSession() {
  try {
    const injected = globalThis.window?.ReactNativeWebView?.injectedObjectJson?.();
    const session = injected ? JSON.parse(injected).campusSession : JSON.parse(localStorage.getItem('gvpcew_session') || 'null');
    if (!session || typeof session.token !== 'string' || !session.token || !session.user ||
        (session.user.roles !== undefined && !Array.isArray(session.user.roles))) return null;
    const roles = assignedRoles(session.user);
    if (!roles.length) return null;
    const normalized = {...session, user: {...session.user, roles}};
    if (injected) localStorage.setItem('gvpcew_session',JSON.stringify(normalized));
    return normalized;
  } catch { return null; }
}

export function preferredRole(user, requested) {
  const roles=assignedRoles(user);
  const requestedRole=normalizePortalRole(requested),primaryRole=normalizePortalRole(user?.role);
  return roles.includes(requestedRole)?requestedRole:roles.includes(primaryRole)?primaryRole:roles[0];
}
export function roleForPath(path) {
  return Object.keys(rolePaths).find(role=>rolePaths[role]===path) || ({'/student':'student','/faculty':'faculty','/admin':'admin','/student-coordinator':'student_coordinator','/academic-coordinator':'academic_coordinator','/hod':'hod','/student-dashboard':'student','/faculty-dashboard':'faculty','/admin-dashboard':'admin','/student/coordinator':'student_coordinator','/academic-coordinator/dashboard':'academic_coordinator'})[path];
}
export function accountStorageKey(key) { return key+':'+(readSession()?.user?.id||'signed-out'); }

export function rememberAttendanceLink() {
  const code = new URLSearchParams(window.location.search).get('attendanceCode');
  if (window.location.pathname === rolePaths.student && /^[A-Z0-9]{10}$/i.test(code || '')) {
    sessionStorage.setItem('gvpcew_attendance_code', code.toUpperCase());
  }
}

export function destinationForRole(role) {
  const normalizedRole=normalizePortalRole(role);
  const code = sessionStorage.getItem('gvpcew_attendance_code');
  if (normalizedRole === 'student' && /^[A-Z0-9]{10}$/.test(code || '')) {
    sessionStorage.removeItem('gvpcew_attendance_code');
    return rolePaths.student + '?attendanceCode=' + encodeURIComponent(code);
  }
  return rolePaths[normalizedRole] || '/index.html';
}
