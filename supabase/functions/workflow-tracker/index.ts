// Edge function: workflow-tracker
// Tracks workflow stages for a job/work item. Routes:
// POST /workflow-tracker/create -> create item
// POST /workflow-tracker/advance -> advance stage
// GET  /workflow-tracker/:id -> get item

console.info('workflow-tracker started');

const STAGES = [
  'apply for work',
  'work in progress',
  'review and verify',
  'payout and completion',
  'review and rate'
];

Deno.serve(async (req) => {
  try {
    const url = new URL(req.url);
    const pathname = url.pathname.replace(/\/+$/,'');

    // simple router
    if (req.method === 'POST' && pathname === '/workflow-tracker/create') {
      const body = await req.json().catch(()=>({}));
      const id = crypto.randomUUID();
      const item = {
        id,
        metadata: body.metadata ?? {},
        stage_index: 0,
        stage: STAGES[0],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      // In production, persist to DB using SUPABASE_SERVICE_ROLE_KEY + SUPABASE_URL
      // For now return the created item
      return new Response(JSON.stringify({ok:true,item}), {headers:{'Content-Type':'application/json'}});
    }

    if (req.method === 'POST' && pathname === '/workflow-tracker/advance') {
      const body = await req.json().catch(()=>({}));
      if (!body.id || typeof body.stage_index !== 'number') {
        return new Response(JSON.stringify({error:'Provide id and stage_index (number)'}), {status:400, headers:{'Content-Type':'application/json'}});
      }
      const idx = Math.max(0, Math.min(STAGES.length-1, body.stage_index));
      const item = {
        id: body.id,
        stage_index: idx,
        stage: STAGES[idx],
        updated_at: new Date().toISOString()
      };
      return new Response(JSON.stringify({ok:true,item}), {headers:{'Content-Type':'application/json'}});
    }

    // GET /workflow-tracker?id=... or /workflow-tracker/:id
    if (req.method === 'GET' && pathname.startsWith('/workflow-tracker')) {
      const parts = pathname.split('/').filter(Boolean);
      let id = null;
      if (parts.length === 2) id = parts[1];
      else id = new URL(req.url).searchParams.get('id');
      if (!id) return new Response(JSON.stringify({error:'id required'}), {status:400, headers:{'Content-Type':'application/json'}});
      // In production fetch from DB. Return mock example response
      const example = {
        id,
        metadata: {},
        stage_index: 0,
        stage: STAGES[0],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      return new Response(JSON.stringify({ok:true,item:example}), {headers:{'Content-Type':'application/json'}});
    }

    return new Response(JSON.stringify({error:'Not found'}), {status:404, headers:{'Content-Type':'application/json'}});
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({error: 'Internal error'}), {status:500, headers:{'Content-Type':'application/json'}});
  }
});