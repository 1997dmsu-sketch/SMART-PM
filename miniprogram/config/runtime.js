// Confirmed existing WeChat environment for backend integration.
// Real device commands remain disabled until authorization/hardware validation.
module.exports = {
  mode: 'live',
  cloudEnv: 'cloud1-d6gs08jbb8aa7a138',
  allowDeviceOperations: false,
  // Formal-review candidate: hide the experience-only check-in / face entry.
  // This remains a UI flag and never grants or revokes server-side access.
  checkinFaceTestEntry: false,
  // Read live property data; the bundled test fixture is disabled.
  testPropertyPreset: false
};
