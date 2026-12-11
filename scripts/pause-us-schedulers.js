'use strict';
// After a functions deploy, Cloud Scheduler enables the US job again.
// Pause that US job only when its Seoul counterpart is ENABLED.
// Prints job state only. Pass --pause-us to pause. Exits 1 if both stay ENABLED.
const { execSync } = require('child_process');
const path = require('path');

const pairs = [
  ['expireTimedLicenses', 'expireTimedLicenses', 'every 60 minutes', 'Asia/Seoul'],
  ['processAdminScheduledEmails', 'processAdminScheduledEmails', 'every 1 minutes', 'Asia/Seoul'],
  ['processAdminBulkCredits', 'processAdminBulkCredits', 'every 1 minutes', 'Asia/Seoul'],
  ['reconcilePortOnePayments', 'reconcilePortOnePayments', 'every 12 hours', 'Asia/Seoul'],
  ['refundStalePointJobs', 'refundStalePointJobsSeoul', 'every 30 minutes', 'UTC']
];

function toolsRoot() {
  const root = execSync('npm root -g', { encoding: 'utf8' }).trim();
  return path.join(root, 'firebase-tools');
}

function jobId(name, region) {
  return `firebase-schedule-${name}-${region}`;
}

async function getJob(token, region, name) {
  const id = jobId(name, region);
  const url = `https://cloudscheduler.googleapis.com/v1/projects/midiaistudio/locations/${region}/jobs/${id}`;
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 404) return { id, state: 'MISSING' };
  if (!res.ok) return { id, state: 'HTTP_' + res.status };
  const body = await res.json();
  return {
    id,
    state: body.state || '',
    schedule: body.schedule || '',
    timeZone: body.timeZone || ''
  };
}

async function pauseJob(token, region, id) {
  const url = `https://cloudscheduler.googleapis.com/v1/projects/midiaistudio/locations/${region}/jobs/${id}:pause`;
  const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  return res.status;
}

async function main() {
  const tools = toolsRoot();
  const auth = require(path.join(tools, 'lib/auth'));
  const apiv2 = require(path.join(tools, 'lib/apiv2'));
  const { configstore } = require(path.join(tools, 'lib/configstore'));
  const tokens = configstore.get('tokens');
  if (!tokens || !tokens.refresh_token) {
    console.error('firebase login is required');
    process.exit(1);
  }
  auth.setRefreshToken(tokens.refresh_token);
  apiv2.setRefreshToken(tokens.refresh_token);
  const token = await apiv2.getAccessToken();
  const apply = process.argv.includes('--pause-us');
  let blocked = 0;
  for (const [usName, seoulName, schedule, timeZone] of pairs) {
    let us = await getJob(token, 'us-central1', usName);
    const seoul = await getJob(token, 'asia-northeast3', seoulName);
    let paused = 0;
    const seoulReady = seoul.state === 'ENABLED'
      && seoul.schedule === schedule
      && seoul.timeZone === timeZone;
    if (apply && us.state === 'ENABLED' && seoulReady) {
      paused = await pauseJob(token, 'us-central1', us.id);
      us = await getJob(token, 'us-central1', usName);
    }
    const bothEnabled = us.state === 'ENABLED' && seoul.state === 'ENABLED';
    if (bothEnabled || !seoulReady) blocked += 1;
    console.log(JSON.stringify({
      usName,
      seoulName,
      us: us.state,
      seoul: seoul.state,
      seoulSchedule: seoul.schedule,
      seoulTimeZone: seoul.timeZone,
      paused
    }));
  }
  if (blocked) process.exit(1);
}

main().catch((err) => {
  console.error(String(err && err.message || err).slice(0, 300));
  process.exit(1);
});
