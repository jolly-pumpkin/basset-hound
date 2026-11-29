// What is deployed (Basset's recheck reads this through recheck.deployed_sha_url): the commit the
// app was built from, from DEMO_GIT_SHA.
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ sha: process.env.DEMO_GIT_SHA ?? 'dev' });
}
