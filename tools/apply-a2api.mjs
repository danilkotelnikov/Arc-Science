// Installs the A2API provider route into the Arc Harness profiles and stores the local gateway key.
//   node tools/apply-a2api.mjs
import { installArcProfile, profileStatus } from '../plugins/arc-a2api/lib/arc-profile.mjs';

const result = installArcProfile();
console.log(`A2API profile installed: port ${result.port}, ${result.models} models`);
for (const profile of result.profiles) {
  if (profile.missing) console.log(`  ${profile.profile}: profile not found`);
  else if (profile.reason) console.log(`  ${profile.profile}: ${profile.reason}`);
  else console.log(`  ${profile.profile}: ${profile.updated ? 'updated' : 'already current'}`);
}
console.log(`credential updated: ${result.credentialUpdated}`);
console.log(`status: ${profileStatus().map((s) => `${s.profile}=${s.hasA2api ? 'ok' : 'missing'}`).join(' ')}`);
