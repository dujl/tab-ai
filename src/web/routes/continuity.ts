import { body, json, type RouteContext } from '../http.js';

export async function handleContinuityRoutes(ctx: RouteContext): Promise<boolean> {
  const { manager, path, method, request, response } = ctx;
  if (path === '/api/continuity' && method === 'GET')
    return json(response, 200, manager.continuity.state());
  if (path === '/api/continuity/pairings' && method === 'POST')
    return json(response, 201, manager.continuity.pair(await body(request)));
  const pairing = /^\/api\/continuity\/pairings\/([a-f0-9]+)\/confirm$/.exec(path);
  if (pairing && method === 'POST')
    return json(response, 200, manager.continuity.confirm(pairing[1]!, await body(request)));
  if (path === '/api/continuity/invitations/options' && method === 'GET')
    return json(response, 200, manager.continuity.invitationOptions());
  if (path === '/api/continuity/invitations' && method === 'POST')
    return json(response, 201, manager.continuity.invite(await body(request)));
  const invitation = /^\/api\/continuity\/invitations\/([a-f0-9]{16})\/revoke$/.exec(path);
  if (invitation && method === 'POST')
    return json(response, 200, manager.continuity.revokeInvitation(invitation[1]!));
  const personal = /^\/api\/continuity\/links\/([a-f0-9-]{36})\/policy$/.exec(path);
  if (personal && method === 'POST')
    return json(response, 200, manager.continuity.policy(personal[1]!, await body(request)));
  const requestTargets = /^\/api\/continuity\/requests\/([a-f0-9]{16})$/.exec(path);
  if (requestTargets && method === 'GET')
    return json(response, 200, manager.continuity.targets(requestTargets[1]!));
  const decision = /^\/api\/continuity\/requests\/([a-f0-9]{16})\/decision$/.exec(path);
  if (decision && method === 'POST')
    return json(response, 200, manager.continuity.decide(decision[1]!, await body(request)));
  const removal = /^\/api\/continuity\/(entries|links)\/([a-f0-9-]+)\/revoke$/.exec(path);
  if (removal && method === 'POST')
    return json(
      response,
      200,
      removal[1] === 'links'
        ? manager.continuity.unlink(removal[2]!)
        : manager.continuity.revoke(removal[2]!, await body(request)),
    );
  const entries = /^\/api\/task-nodes\/((?:task|session):[a-f0-9-]{36})\/entries(\/preview)?$/.exec(
    path,
  );
  if (entries && method === 'GET' && !entries[2])
    return json(response, 200, manager.continuity.entries(entries[1]!));
  if (entries && method === 'POST')
    return json(
      response,
      200,
      entries[2]
        ? manager.continuity.preview(entries[1]!, await body(request))
        : manager.continuity.grant(entries[1]!, await body(request)),
    );

  return false;
}
