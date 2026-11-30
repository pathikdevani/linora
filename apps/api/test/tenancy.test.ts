// Authorization matrix over the WHOLE route table (acceptance: every route has auth, scope and role and a
// 401/403/404 test). Each route is called anonymously, by a foreign tenant, by members below the route's
// role, by a PAT without the route's scope, and by a PAT allow-listed to another project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { API, apiPath, roleAtLeast, type ApiRoute, type RouteDef } from '@linorahq/shared';
import { SESSION_ONLY } from '../src/router.ts';
import { Client, addMember, dbSkip, makePat, newProjectWithFile, newUser, startStack } from './support/harness.ts';

const ROUTES = Object.entries(API) as [ApiRoute, RouteDef][];

test('every route enforces authentication, scope, role and tenant isolation', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const owner = await newUser(s.base, 'Owner');
    const { projectId, fileId, pageId } = await newProjectWithFile(owner);
    const editor = await newUser(s.base, 'Editor');
    const viewer = await newUser(s.base, 'Viewer');
    await addMember(owner, projectId, editor.email, 'editor');
    await addMember(owner, projectId, viewer.email, 'viewer');
    const foreign = await newUser(s.base, 'Foreign');
    const foreignProject = await newProjectWithFile(foreign);
    const ownerPat = await makePat(owner, ['files:read']);
    const readPat = Client.pat(s.base, ownerPat.secret);
    // A PAT of the owner, restricted to a different project the owner also belongs to.
    const other = await owner.post('/v1/projects', { name: 'Other' });
    const elsewhere = Client.pat(s.base, (await makePat(owner, ['files:read', 'files:write', 'projects:admin'], [other.body.id])).secret);
    const foreignPat = Client.pat(s.base, (await makePat(foreign, ['files:read', 'files:write', 'projects:admin'])).secret);

    const sessionId = (await owner.get('/v1/me/sessions')).body[0].id as string;
    const params = { projectId, fileId, pageId, userId: owner.userId, tokenId: ownerPat.id, sessionId };
    const bodies: Partial<Record<ApiRoute, unknown>> = {
      realtimeToken: { fileId },
      createToken: { name: 't', scopes: ['files:read'] },
      createProject: { name: 'x' },
      updateProject: { name: 'x' },
      addMember: { email: foreign.email, role: 'viewer' },
      updateMember: { role: 'viewer' },
      createFile: { name: 'x' },
      updateFile: { name: 'x' },
      createPage: { name: 'x' },
      updatePage: { name: 'x' },
      applyOps: { ops: [{ op: 'delete', ids: ['1:1'] }] },
      getNodes: { ids: ['0:0'] },
      searchNodes: { name: 'x' },
    };
    const queries: Partial<Record<ApiRoute, string>> = { changes: '?since=0' };
    const call = (c: Client, name: ApiRoute) => {
      const def = API[name] as RouteDef;
      return c.req(def.method, apiPath(name, params) + (queries[name] ?? ''), bodies[name]);
    };
    const tenantScoped = (name: ApiRoute, def: RouteDef) => def.path.includes(':projectId') || def.path.includes(':fileId') || name === 'realtimeToken';

    let checks = 0;
    for (const [name, def] of ROUTES) {
      if (def.auth === 'none') continue;
      const anon = new Client(s.base);
      assert.equal((await call(anon, name)).status, 401, `${name}: anonymous`);
      checks++;

      if (tenantScoped(name, def) || name === 'revokeToken' || name === 'revokeSession') {
        const r = await call(foreign, name);
        assert.equal(r.status, 404, `${name}: foreign tenant got ${r.status} ${JSON.stringify(r.body)}`);
        checks++;
        if (!SESSION_ONLY.has(name)) {
          const rp = await call(foreignPat, name);
          assert.equal(rp.status, 404, `${name}: foreign PAT got ${rp.status}`);
          checks++;
        }
      }
      if (def.role && !roleAtLeast('viewer', def.role)) {
        const r = await call(viewer, name);
        assert.equal(r.status, 403, `${name}: viewer got ${r.status} ${JSON.stringify(r.body)}`);
        checks++;
      }
      if (def.role === 'owner') {
        const r = await call(editor, name);
        assert.equal(r.status, 403, `${name}: editor got ${r.status}`);
        checks++;
      }
      if (SESSION_ONLY.has(name) || (def.scope && def.scope !== 'files:read')) {
        const r = await call(readPat, name);
        assert.equal(r.status, 403, `${name}: files:read PAT got ${r.status} ${JSON.stringify(r.body)}`);
        checks++;
      }
      if (tenantScoped(name, def)) {
        const r = await call(elsewhere, name);
        assert.equal(r.status, 404, `${name}: PAT allow-listed elsewhere got ${r.status}`);
        checks++;
      }
    }
    // Nothing above may have changed the owner's resources.
    const f = await owner.get(`/v1/files/${fileId}`);
    assert.equal(f.status, 200);
    assert.equal(f.body.file.name, 'F');
    assert.equal(f.body.pages.length, 1);
    assert.equal((await owner.get(`/v1/projects/${projectId}/members`)).body.length, 3);
    assert.equal((await foreign.get(`/v1/projects/${foreignProject.projectId}/members`)).body.length, 1);
    assert.equal((await owner.get('/v1/me')).status, 200, "the owner's session survived every foreign call");
    assert.ok(checks > 100, `only ${checks} checks ran`);
  } finally {
    await s.stop();
  }
});

test('ids in paths never grant access: malformed and unknown ids are 404', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const { fileId } = await newProjectWithFile(u);
    for (const path of ['/v1/files/not-a-uuid', `/v1/files/${crypto.randomUUID()}`, `/v1/files/${fileId}/pages/${crypto.randomUUID()}/snapshot`, '/v1/projects/1%20or%201=1/files']) {
      assert.equal((await u.get(path)).status, 404, path);
    }
    assert.equal((await u.post('/v1/realtime/token', { fileId: 'nope' })).status, 400);
    assert.equal((await u.post('/v1/realtime/token', { fileId: crypto.randomUUID() })).status, 404);
  } finally {
    await s.stop();
  }
});
