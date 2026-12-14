const API_BASE = '/api';

class ApiClient {
  constructor() {
    this.token = localStorage.getItem('calo-token');
  }

  setToken(token) {
    this.token = token;
    if (token) {
      localStorage.setItem('calo-token', token);
    } else {
      localStorage.removeItem('calo-token');
    }
  }

  getToken() {
    return this.token;
  }

  async request(path, options = {}) {
    const headers = {
      ...(options.headers || {}),
    };

    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    // Don't set Content-Type for FormData (let browser set boundary)
    if (!(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
    });

    // Handle PDF responses
    if (res.headers.get('content-type')?.includes('application/pdf')) {
      if (!res.ok) throw new Error('PDF generation failed');
      return res.blob();
    }

    // If the upstream proxy / render returns HTML (timeout, 502, etc), JSON.parse
    // chokes with a useless 'Unexpected token <' message. Detect and translate.
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      const text = await res.text();
      const isHtml = /<!doctype|<html/i.test(text);
      const error = new Error(
        isHtml
          ? `Server returned HTML instead of JSON (likely a timeout or proxy error). Status ${res.status}.`
          : `Unexpected response (status ${res.status})`
      );
      error.status = res.status;
      throw error;
    }

    const data = await res.json();

    if (!res.ok) {
      const msg = data.detail ? `${data.error || 'Request failed'} — ${data.detail}` : (data.error || 'Request failed');
      const error = new Error(msg);
      error.status = res.status;
      error.detail = data.detail;
      throw error;
    }

    return data;
  }

  // Auth
  async login(email, password) {
    const data = await this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    this.setToken(data.token);
    return data;
  }

  async register(fields) {
    const data = await this.request('/auth/register', {
      method: 'POST',
      body: JSON.stringify(fields),
    });
    if (data.token) this.setToken(data.token);
    return data;
  }

  async getMe() {
    return this.request('/auth/me');
  }

  async updateProfile(fields) {
    return this.request('/auth/profile', {
      method: 'PUT',
      body: JSON.stringify(fields),
    });
  }

  async changePassword(currentPassword, newPassword) {
    return this.request('/auth/password', {
      method: 'PUT',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  }

  async getUsers() {
    return this.request('/auth/users');
  }

  async toolAccessList(tool) {
    return this.request(`/tool-access/${tool}`);
  }

  async toolAccessGrant(tool, userId) {
    return this.request(`/tool-access/${tool}`, { method: 'POST', body: JSON.stringify({ userId }) });
  }

  async toolAccessRevoke(tool, userId) {
    return this.request(`/tool-access/${tool}/${userId}`, { method: 'DELETE' });
  }

  async toggleUser(userId) {
    return this.request(`/auth/users/${userId}/toggle`, { method: 'PATCH' });
  }

  async setUserRole(userId, role) {
    return this.request(`/auth/users/${userId}/role`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    });
  }

  async deleteUser(userId) {
    return this.request(`/auth/users/${userId}`, { method: 'DELETE' });
  }

  // Upload
  async uploadFile(file) {
    const formData = new FormData();
    formData.append('file', file);
    return this.request('/upload', {
      method: 'POST',
      body: formData,
    });
  }

  // Diagnostics — admin connectivity check for external integrations
  async testConnections() {
    return this.request('/diagnostics/connections');
  }

  // Time & Attendance — run a per-country overtime report from an attendance
  // export (+ optional HR master files). Returns the structured result plus
  // an Excel workbook as base64.
  async runTimeAttendance(attendanceFile, masterFiles = [], { month, masterSheets, entities, scheduleFile } = {}) {
    const fd = new FormData();
    fd.append('attendance', attendanceFile);
    for (const f of masterFiles) fd.append('masters', f);
    if (scheduleFile) fd.append('schedule', scheduleFile);
    if (month) fd.append('month', month);
    if (masterSheets && masterSheets.length) fd.append('masterSheets', JSON.stringify(masterSheets));
    if (entities && entities.length) fd.append('entities', JSON.stringify(entities));
    return this.request('/time-attendance/run', { method: 'POST', body: fd });
  }

  // AI
  async analyzeData(dataSummary, provider, customPrompt, templateId) {
    const payload = { dataSummary, provider, customPrompt };
    if (templateId) payload.templateId = templateId;
    return this.request('/ai/analyze', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async chatAI(message, reportContext, provider, history) {
    return this.request('/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ message, reportContext, provider, history }),
    });
  }

  async planChat(history, provider) {
    return this.request('/ai/plan', {
      method: 'POST',
      body: JSON.stringify({ history, provider }),
    });
  }

  async refineSection(reportData, sectionIndex, instruction, provider) {
    return this.request('/ai/refine', {
      method: 'POST',
      body: JSON.stringify({ reportData, sectionIndex, instruction, provider }),
    });
  }

  async getProviders() {
    return this.request('/ai/providers');
  }

  // Reports
  async getReports(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/reports?${query}`);
  }

  async getReport(id) {
    return this.request(`/reports/${id}`);
  }

  async createReport(report) {
    return this.request('/reports', {
      method: 'POST',
      body: JSON.stringify(report),
    });
  }

  async assistantQuery(question, history = [], plan = null) {
    return this.request('/assistant/query', {
      method: 'POST',
      body: JSON.stringify({ question, history, plan }),
    });
  }

  async assistantSheetAppend(sheetUrl, columns, rows) {
    return this.request('/assistant/sheet-append', {
      method: 'POST',
      body: JSON.stringify({ sheetUrl, columns, rows }),
    });
  }

  async updateReport(id, updates) {
    return this.request(`/reports/${id}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  }

  async deleteReport(id) {
    return this.request(`/reports/${id}`, { method: 'DELETE' });
  }

  async updateReportStatus(id, status) {
    return this.request(`/reports/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  async getPublishedReports() {
    return this.request('/reports/shared/all');
  }

  // Templates
  async getTemplates(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(`/templates?${query}`);
  }

  async getTemplate(id) {
    return this.request(`/templates/${id}`);
  }

  async createTemplate(template) {
    return this.request('/templates', {
      method: 'POST',
      body: JSON.stringify(template),
    });
  }

  async updateTemplate(id, updates) {
    return this.request(`/templates/${id}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
  }

  async deleteTemplate(id) {
    return this.request(`/templates/${id}`, { method: 'DELETE' });
  }

  async useTemplate(id) {
    return this.request(`/templates/${id}/use`, { method: 'POST' });
  }

  async getTemplateCategories() {
    return this.request('/templates/categories');
  }

  // Export
  async exportHTML(reportData, brandColor, title, password, variant, tweaks) {
    const payload = { reportData, brandColor, title };
    if (password) payload.password = password;
    if (variant) payload.variant = variant;
    if (tweaks && typeof tweaks === 'object') payload.tweaks = tweaks;
    return this.request('/export/html', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async exportPDF(html) {
    return this.request('/export/pdf', {
      method: 'POST',
      body: JSON.stringify({ html }),
    });
  }

  async deployNetlify(siteName, reportId, options = {}) {
    // Server rebuilds the HTML from the stored report; we only send the
    // styling options (variant/tweaks/password/brandColor/title) + reportId.
    return this.request('/export/netlify', {
      method: 'POST',
      body: JSON.stringify({ siteName, reportId, ...options }),
    });
  }

  async toggleVisibility(id, visibility) {
    return this.request(`/reports/${id}/visibility`, {
      method: 'PATCH',
      body: JSON.stringify({ visibility }),
    });
  }


  async shareReport(id, { visibility, sharedWith }) {
    return this.request(`/reports/${id}/share`, {
      method: 'PATCH',
      body: JSON.stringify({ visibility, sharedWith }),
    });
  }

  async getUsersForShare() {
    return this.request('/auth/users-for-share');
  }

  // Dashboard
  async getDashboardStats() {
    return this.request('/dashboard/stats');
  }

  // Zelt
  async zeltStatus() {
    return this.request('/zelt/status');
  }
  async zeltOauthInit() {
    return this.request('/zelt/oauth/init', { method: 'POST' });
  }
  async zeltDisconnect() {
    return this.request('/zelt/disconnect', { method: 'POST' });
  }
  async zeltEntities() {
    return this.request('/zelt/entities');
  }
  async zeltDepartments() {
    return this.request('/zelt/departments');
  }
  async zeltBalances(entity, asOfDate = null, departments = []) {
    const params = { entity };
    if (asOfDate) params.asOfDate = asOfDate;
    if (departments && departments.length) params.departments = departments.join(',');
    const q = new URLSearchParams(params).toString();
    return this.request(`/zelt/balances?${q}`);
  }
  async zeltClearCache() {
    return this.request('/zelt/cache/clear', { method: 'POST' });
  }
  async zeltAudit({ force = false } = {}) {
    return this.request('/zelt/audit' + (force ? '?force=1' : ''));
  }
  async zeltMobility(refresh = false, filters = null) {
    const p = new URLSearchParams();
    if (refresh) p.set('refresh', 'true');
    if (filters) for (const [k, v] of Object.entries(filters)) if (Array.isArray(v) && v.length) p.set(k, v.join(','));
    const qs = p.toString();
    return this.request(`/zelt/mobility${qs ? `?${qs}` : ''}`);
  }
  async zeltWatch() {
    return this.request('/zelt/watch');
  }
  async zeltWatchRun() {
    return this.request('/zelt/watch/run', { method: 'POST' });
  }
  async zeltWatchDigest() {
    return this.request('/zelt/watch/digest', { method: 'POST' });
  }
  async zeltWatchCompDigest() {
    return this.request('/zelt/watch/comp-digest', { method: 'POST' });
  }
  async zeltWatchCompAccess() {
    return this.request('/zelt/watch/comp-access');
  }
  // Entity → HR-admin mapping + per-entity comp notifications
  async zeltEntityAdmins() {
    return this.request('/zelt/entity-admins');
  }
  async zeltSaveEntityAdmin(payload) {
    return this.request('/zelt/entity-admins', { method: 'POST', body: JSON.stringify(payload) });
  }
  async zeltDeleteEntityAdmin(entity) {
    return this.request(`/zelt/entity-admins/${encodeURIComponent(entity)}`, { method: 'DELETE' });
  }
  async zeltWatchCompEntityReport() {
    return this.request('/zelt/watch/comp-entity-report', { method: 'POST' });
  }
  async zeltWatchCompEmails() {
    return this.request('/zelt/watch/comp-emails', { method: 'POST' });
  }
  async zeltCompEmailTest(to) {
    return this.request('/zelt/watch/comp-email-test', { method: 'POST', body: JSON.stringify(to ? { to } : {}) });
  }
  async zeltCompDmTest(to) {
    return this.request('/zelt/watch/comp-dm-test', { method: 'POST', body: JSON.stringify(to ? { to } : {}) });
  }
  async zeltOtRoster(entity) {
    return this.request('/zelt/ot-roster' + (entity ? `?entity=${encodeURIComponent(entity)}` : ''));
  }
  async zeltOtEntities() {
    return this.request('/zelt/ot-entities');
  }
  async zeltHrAccess() {
    return this.request('/zelt/hr-access');
  }
  async zeltMasterfileSheetConfig() {
    return this.request('/zelt/masterfile-sheet/config');
  }
  async zeltMasterfileSheet(sheetId) {
    return this.request('/zelt/masterfile-sheet' + (sheetId ? `?sheetId=${encodeURIComponent(sheetId)}` : ''));
  }
  async getActivity(limit = 200) {
    return this.request('/auth/activity' + (limit ? `?limit=${encodeURIComponent(limit)}` : ''));
  }
  async trackTool(tool, path) {
    return this.request('/auth/activity/track', { method: 'POST', body: JSON.stringify({ tool, path }) });
  }
  async getActivityPeople() {
    return this.request('/auth/activity/people');
  }
  async getActivityUser(id, limit = 300) {
    return this.request(`/auth/activity/user/${encodeURIComponent(id)}?limit=${limit}`);
  }
  async zeltVerifyEmail(email) {
    return this.request('/zelt/verify-email?email=' + encodeURIComponent(email));
  }
  async zeltSetHrAccess(userId, entities) {
    return this.request('/zelt/hr-access', { method: 'POST', body: JSON.stringify({ userId, entities }) });
  }
  // Saved OT calculator runs (history)
  async otRunsList() {
    return this.request('/ot-runs');
  }
  async otRunGet(id) {
    return this.request(`/ot-runs/${id}`);
  }
  async otRunSave(payload) {
    return this.request('/ot-runs', { method: 'POST', body: JSON.stringify(payload) });
  }
  async otRunUpdate(id, payload) {
    return this.request(`/ot-runs/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
  }
  async otRunFinalize(id) {
    return this.request(`/ot-runs/${id}/finalize`, { method: 'POST' });
  }
  async otRunDelete(id) {
    return this.request(`/ot-runs/${id}`, { method: 'DELETE' });
  }
  // Zelt report builder
  async zeltReportDimensions() {
    return this.request('/zelt/report/dimensions');
  }
  async zeltReportWarm(force = false) {
    return this.request('/zelt/report/warm', { method: 'POST', body: JSON.stringify({ force }) });
  }
  async zeltReportStatus() {
    return this.request('/zelt/report/status');
  }
  async zeltHeadcount(asOf) {
    return this.request(`/zelt/headcount${asOf ? `?asOf=${encodeURIComponent(asOf)}` : ''}`);
  }
  async zeltReportRun(filters, fields) {
    return this.request('/zelt/report/run', { method: 'POST', body: JSON.stringify({ filters, fields }) });
  }

  // Logout
  logout() {
    this.setToken(null);
  }
}

export const api = new ApiClient();
export default api;
