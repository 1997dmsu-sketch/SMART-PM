// Remote-door release. Server eligibility and device bindings remain authoritative.
module.exports = {
  mode: 'live',
  cloudEnv: 'cloud1-d6gs08jbb8aa7a138',
  allowDeviceOperations: true,
  allowResidentFaceOperations: true,
  // The deployed function manages one profile per resident, with one task per authorized gate.
  residentFaceProtocol: 'profile-v1',
  allowLockCredentialOperations: false,
  // Formal-review candidate: hide the experience-only check-in / face entry.
  // This remains a UI flag and never grants or revokes server-side access.
  checkinFaceTestEntry: false,
  // Read live property data; the bundled test fixture is disabled.
  testPropertyPreset: false,
  // Shared presentation preference for existing and future accounts.
  // Leave deviceId empty until a real cloud device record is independently mapped.
  // This preference never grants access or adds an entry to the authorized list.
  defaultGate: { name: '栖山苑大门', deviceId: '' }
};
