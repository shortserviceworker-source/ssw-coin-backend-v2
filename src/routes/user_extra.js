
const router=require('express').Router();
const {z}=require('zod');
const {pool}=require('../services/db');
const uid=req=>Number(req.user.sub);

router.get('/referrals',async(req,res,next)=>{try{const q=await pool.query(`SELECT u.referral_code,COUNT(r.id)::int total_referrals,COUNT(r.id) FILTER(WHERE r.referral_status='qualified' AND r.risk_flag=false AND ru.account_status='active' AND ru.email_verified=true)::int qualified_referrals FROM users u LEFT JOIN referrals r ON r.referrer_id=u.id LEFT JOIN users ru ON ru.id=r.referred_user_id WHERE u.id=$1 GROUP BY u.id,u.referral_code`,[uid(req)]);res.json({referrals:q.rows[0]||{referral_code:null,total_referrals:0,qualified_referrals:0}});}catch(e){next(e)}});

router.get('/withdrawal-options',async(req,res,next)=>{try{const [bal,ref,methods]=await Promise.all([pool.query('SELECT COALESCE(b.available_balance_usd,0)::numeric(18,6) balance FROM wallets w LEFT JOIN wallet_available_balances b ON b.wallet_id=w.id WHERE w.user_id=$1',[uid(req)]),pool.query('SELECT required_active_referrals,withdrawal_referral_enabled FROM referral_settings WHERE is_current=true LIMIT 1'),pool.query("SELECT method_code,minimum_withdrawal_usd,maximum_withdrawal_usd FROM payment_method_settings WHERE is_enabled=true ORDER BY method_code")]);const count=await pool.query('SELECT qualified_referral_count FROM qualified_referral_counts WHERE referrer_id=$1',[uid(req)]).catch(()=>({rows:[]}));res.json({balance_usd:bal.rows[0]?.balance||'0.000000',eligible_referrals:count.rows[0]?.qualified_referral_count||0,required_referrals:ref.rows[0]?.required_active_referrals||15,referral_condition_enabled:ref.rows[0]?.withdrawal_referral_enabled??true,referral_condition_met:false,methods:[],withdrawals_enabled:false,note:'Withdrawal requests and payout are disabled.'});}catch(e){next(e)}});

router.get('/withdrawals',async(req,res,next)=>{try{const r=await pool.query('SELECT id,amount_usd,payment_method,withdrawal_status,created_at,reviewed_at FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',[uid(req)]);res.json({withdrawals:r.rows,note:'Withdrawal submission and payout are disabled.'});}catch(e){next(e)}});

router.post('/withdrawals',(_req,res)=>res.status(403).json({error:'Withdrawal submission is disabled until legal, provider and security approval.'}));

router.get('/tasks',async(req,res,next)=>{try{
 const r=await pool.query(`SELECT t.id,t.title,t.description,t.task_url,COALESCE(t.reward_amount_usd,r.default_task_reward_usd,0) reward_amount_usd,COALESCE(t.timer_seconds,s.default_timer_seconds,60) timer_seconds,t.repeat_policy,t.daily_completion_cap,t.display_order FROM tasks t LEFT JOIN reward_settings r ON r.is_current=true LEFT JOIN task_daily_settings s ON s.is_current=true WHERE t.is_active=true ORDER BY t.display_order,t.id`);
 res.json({tasks:r.rows});
}catch(e){next(e)}});

router.post('/tasks/:id/start',async(req,res,next)=>{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'Invalid task ID'});const c=await pool.connect();try{
 await c.query('BEGIN');
 const ctl=await c.query('SELECT tasks_enabled,task_system_enabled,maintenance_mode,maintenance_enabled FROM system_controls WHERE id=1');
 if(!ctl.rowCount||!ctl.rows[0].tasks_enabled||!ctl.rows[0].task_system_enabled||ctl.rows[0].maintenance_mode||ctl.rows[0].maintenance_enabled){await c.query('ROLLBACK');return res.status(403).json({error:'Task system is currently unavailable'});}
 const t=await c.query(`SELECT t.*,COALESCE(s.default_timer_seconds,60) default_timer,COALESCE(t.reward_amount_usd,r.default_task_reward_usd,0) effective_reward FROM tasks t LEFT JOIN task_daily_settings s ON s.is_current=true LEFT JOIN reward_settings r ON r.is_current=true WHERE t.id=$1 AND t.is_active=true FOR SHARE OF t`,[id]);
 if(!t.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Task not found'});}
 const seconds=t.rows[0].timer_seconds ?? t.rows[0].default_timer;
 const r=await c.query(`INSERT INTO task_sessions(user_id,task_id,timer_seconds_snapshot,reward_amount_snapshot,task_url_snapshot,expires_at) VALUES($1,$2,$3,$4,$5,NOW()+($3 * INTERVAL '1 second')) RETURNING id,task_id,timer_seconds_snapshot,reward_amount_snapshot,task_url_snapshot,started_at,expires_at,session_status`,[uid(req),id,seconds,t.rows[0].effective_reward,t.rows[0].task_url]);
 await c.query('COMMIT');res.status(201).json({session:r.rows[0]});
}catch(e){await c.query('ROLLBACK');next(e)}finally{c.release()}});

router.post('/tasks/sessions/:sessionId/complete',async(req,res,next)=>{const c=await pool.connect();try{
 await c.query('BEGIN');
 const s=await c.query(`SELECT ts.*,t.repeat_policy,t.daily_completion_cap,t.is_active FROM task_sessions ts JOIN tasks t ON t.id=ts.task_id WHERE ts.id=$1 AND ts.user_id=$2 FOR UPDATE`,[req.params.sessionId,uid(req)]);
 if(!s.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Task session not found'});}
 const x=s.rows[0];
 if(x.session_status!=='running'||!x.is_active){await c.query('ROLLBACK');return res.status(409).json({error:'Task session is not completable'});}

 // Do not allow completion before the server-side timer finishes.
 const timer=await c.query(
   'SELECT expires_at > NOW() AS too_early FROM task_sessions WHERE id=$1',
   [req.params.sessionId]
 );
 if(!timer.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Task session not found'});}
 if(timer.rows[0].too_early){
   await c.query('ROLLBACK');
   return res.status(409).json({error:'Task timer has not finished yet'});
 }

 await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[String(uid(req)),String(x.task_id)]);
 const day=await c.query(`SELECT ((NOW() AT TIME ZONE COALESCE((SELECT reset_timezone FROM task_daily_settings WHERE is_current=true LIMIT 1),'UTC')) - COALESCE((SELECT reset_local_time FROM task_daily_settings WHERE is_current=true LIMIT 1),TIME '00:00'))::date::text platform_day`);
 const platformDay=day.rows[0].platform_day;
 await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[String(uid(req)),String(platformDay)]);
 const counts=await c.query(`SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE task_id=$2)::int same_task FROM task_completions WHERE user_id=$1 AND platform_day=$3`,[uid(req),x.task_id,platformDay]);
 const settings=await c.query('SELECT daily_task_limit FROM task_daily_settings WHERE is_current=true LIMIT 1');
 if(counts.rows[0].total >= (settings.rows[0]?.daily_task_limit||20)){await c.query('ROLLBACK');return res.status(409).json({error:'Daily task limit reached'});}
 if(x.repeat_policy==='once_ever'){const q=await c.query('SELECT 1 FROM task_completions WHERE user_id=$1 AND task_id=$2 LIMIT 1',[uid(req),x.task_id]);if(q.rowCount){await c.query('ROLLBACK');return res.status(409).json({error:'This task can only be completed once'});}}
 if(x.repeat_policy==='once_daily'&&counts.rows[0].same_task>0){await c.query('ROLLBACK');return res.status(409).json({error:'This task was already completed today'});}
 if(counts.rows[0].same_task>=x.daily_completion_cap){await c.query('ROLLBACK');return res.status(409).json({error:'Daily completion cap reached'});}
 const ctl=await c.query('SELECT reward_system_enabled FROM system_controls WHERE id=1');
 const rewardEnabled=ctl.rows[0]?.reward_system_enabled===true;
 const amount=rewardEnabled?x.reward_amount_snapshot:0;
 const comp=await c.query(`INSERT INTO task_completions(user_id,task_id,session_id,reward_amount_usd,platform_day) VALUES($1,$2,$3,$4,$5) RETURNING id,completed_at,reward_amount_usd`,[uid(req),x.task_id,req.params.sessionId,amount,platformDay]);
 await c.query("UPDATE task_sessions SET session_status='completed',completed_at=NOW() WHERE id=$1",[req.params.sessionId]);
 if(Number(amount)>0){const w=await c.query('INSERT INTO wallets(user_id,currency) VALUES($1,\'USD\') ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id RETURNING id',[uid(req)]);await c.query(`INSERT INTO wallet_ledger(wallet_id,entry_type,amount_usd,reference_type,reference_id,idempotency_key,description) VALUES($1,'task_reward',$2,'task_completion',$3,$4,$5) ON CONFLICT(idempotency_key) DO NOTHING`,[w.rows[0].id,amount,String(comp.rows[0].id),`task-completion:${comp.rows[0].id}`,`Task reward: ${x.task_id}`]);await c.query(`INSERT INTO earnings(user_id,source_type,source_reference_id,amount_usd,reward_status,description) VALUES($1,'task',$2,$3,'credited','Task completion reward')`,[uid(req),String(comp.rows[0].id),amount]);}
 await c.query('COMMIT');
 res.status(201).json({completion:comp.rows[0],rewardCredited:Number(amount)>0});
}catch(e){await c.query('ROLLBACK');if(e.code==='23505')return res.status(409).json({error:'Task session has already been completed'});next(e)}finally{c.release()}});

router.get('/policies',async(req,res,next)=>{try{const lang=String(req.query.language||'en').slice(0,10);const r=await pool.query('SELECT id,policy_type,language_code,title,content,version_number,published_at FROM policy_documents WHERE is_published=true AND language_code=$1 ORDER BY policy_type,version_number DESC',[lang]);res.json({policies:r.rows});}catch(e){next(e)}});

router.post('/policies/:id/accept',async(req,res,next)=>{try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'Invalid policy ID'});const p=await pool.query('SELECT id FROM policy_documents WHERE id=$1 AND is_published=true',[id]);if(!p.rowCount)return res.status(404).json({error:'Published policy not found'});const r=await pool.query('INSERT INTO user_policy_acceptances(user_id,policy_id,ip_address) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id,accepted_at',[uid(req),id,req.ip]);res.status(201).json({accepted:true,record:r.rows[0]||null});}catch(e){next(e)}});

router.get('/support',async(req,res,next)=>{try{const r=await pool.query('SELECT id,ticket_number,subject,category,priority,ticket_status,created_at,updated_at FROM support_tickets WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 100',[uid(req)]);res.json({tickets:r.rows});}catch(e){next(e)}});

router.post('/support',async(req,res,next)=>{const p=z.object({subject:z.string().trim().min(4).max(200),category:z.enum(['payment','withdrawal','task','referral','account','technical','other']),message:z.string().trim().min(5).max(5000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Invalid support request',details:p.error.flatten()});const c=await pool.connect();try{await c.query('BEGIN');const t=await c.query('INSERT INTO support_tickets(user_id,subject,category) VALUES($1,$2,$3) RETURNING id,ticket_number,subject,category,ticket_status,created_at',[uid(req),p.data.subject,p.data.category]);await c.query('INSERT INTO support_messages(ticket_id,sender_user_id,message) VALUES($1,$2,$3)',[t.rows[0].id,uid(req),p.data.message]);await c.query('COMMIT');res.status(201).json({ticket:t.rows[0]});}catch(e){await c.query('ROLLBACK');next(e)}finally{c.release()}});
router.get('/support/:id',async(req,res,next)=>{try{const id=Number(req.params.id);const t=await pool.query('SELECT id,ticket_number,subject,category,priority,ticket_status,created_at,updated_at FROM support_tickets WHERE id=$1 AND user_id=$2',[id,uid(req)]);if(!t.rowCount)return res.status(404).json({error:'Ticket not found'});const m=await pool.query('SELECT id,message,created_at FROM support_messages WHERE ticket_id=$1 AND is_internal_note=false ORDER BY created_at',[id]);res.json({ticket:t.rows[0],messages:m.rows});}catch(e){next(e)}});
router.post('/support/:id/messages',async(req,res,next)=>{const p=z.object({message:z.string().trim().min(1).max(5000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Message is required'});const c=await pool.connect();try{await c.query('BEGIN');const t=await c.query("SELECT id FROM support_tickets WHERE id=$1 AND user_id=$2 AND ticket_status NOT IN ('closed','resolved') FOR UPDATE",[Number(req.params.id),uid(req)]);if(!t.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Open ticket not found'});}const m=await c.query('INSERT INTO support_messages(ticket_id,sender_user_id,message) VALUES($1,$2,$3) RETURNING id,created_at',[t.rows[0].id,uid(req),p.data.message]);await c.query('UPDATE support_tickets SET updated_at=NOW() WHERE id=$1',[t.rows[0].id]);await c.query('COMMIT');res.status(201).json({message:m.rows[0]});}catch(e){await c.query('ROLLBACK');next(e)}finally{c.release()}});

module.exports=router;
