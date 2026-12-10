'use strict';
// Disabled public legacy provisioning/credential path; never reads config or seeds records.
exports.main = async () => ({ code: 'PUBLIC_DATABASE_INITIALIZER_DISABLED', data: null, msg: '旧调试入口已关闭，请使用受控管理接口' });
