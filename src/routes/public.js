const router=require('express').Router();
const {pool}=require('../services/db');
router.get('/settings/telegram',async(_req,res,next)=>{try{const q=await pool.query('SELECT channel_url FROM telegram_settings ORDER BY id DESC LIMIT 1');res.json({channel_url:q.rows[0]?.channel_url||null});}catch(e){next(e)}});
module.exports=router;
