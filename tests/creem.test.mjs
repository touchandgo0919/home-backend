import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setup } from './helpers.mjs';

const admin = 'platform-test-token';
const product = {id:'prod_6OHugJ3n2Pdel2nGZl3DLQ', status:'active', currency:'USD', price:999,
  billing_type:'recurring', billing_period:'every-year', tax_mode:'inclusive'};
async function fixture() {
  const {call,env,sql} = setup();
  const buyer = (await call('auth/register',{name:'Buyer',registration_key:'a'.repeat(64)})).body.token;
  const second = (await call('auth/register',{name:'Second',registration_key:'b'.repeat(64)})).body.token;
  const requests = [];
  env.CREEM_API_KEY = 'fixture';
  env.CREEM_WEBHOOK_SECRET = 'secret';
  env.CREEM_FETCH = async (url, options) => {
    requests.push([url,options.body && JSON.parse(options.body)]);
    if (url.endsWith('products?product_id='+product.id)) return Response.json(product);
    if (url.endsWith('/discounts')) return Response.json({id:'dis_1'});
    return Response.json({id:'ch_1', checkout_url:'https://www.creem.io/checkout/mock'});
  };
  const hook = (eventType,object,valid=true) => {
    const body = {id:'evt_1',eventType,object};
    const sig = createHmac('sha256',valid?'secret':'wrong').update(JSON.stringify(body)).digest('hex');
    return call('billing/webhooks/creem',body,null,'POST',{'creem-signature':sig});
  };
  const coupon = await call('billing/admin/coupons',{code:'SAVE20',discount_percent:20,max_redemptions:1},admin);
  const checkout = (user=buyer,amount=799) => call('billing/checkout',{currency:'USD',coupon_code:'save20',expected_final_amount:amount},user);
  return {call,sql,buyer,second,env,hook,checkout,requests,coupon:coupon.body.coupon};
}

test('platform and tenant admins get free access without consuming coupons or elevating billing privileges',async()=>{
  const {call,sql,checkout,requests} = await fixture();
  sql.exec("INSERT INTO tenant_tokens(tenant_id,name,token,role) VALUES(1,'test','tenant-admin','admin')");
  for (const actor of [admin,'existing-admin','tenant-admin']) {
    assert.equal((await call('pro/status',null,actor)).body.active,true);
    assert.equal((await call('backups',null,actor)).status,200);
    assert.equal((await checkout(actor)).status,409);
  }
  assert.equal((await call('billing/admin/coupons',null,'tenant-admin')).status,403);
  assert.equal(requests.length,0);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM pro_orders').get().n,0);
});

test('Creem first year, coupon reservation, webhook retries, renewal, isolated refunds',async()=>{
  const {call,sql,buyer,second,checkout,requests,hook,coupon} = await fixture();
  const expiry = Date.now()+365*86400000;
  const sub = {id:'sub_1',product:product.id,current_period_end_date:new Date(expiry).toISOString()};
  assert.equal((await checkout(buyer,800)).status,409);
  const first = await checkout();
  assert.equal(first.status,201);
  const order = first.body.order;
  assert.equal((await checkout()).body.checkout_url,first.body.checkout_url);
  assert.equal((await call('billing/orders/'+order.id,null,buyer)).body.order.checkout_url,first.body.checkout_url);
  assert.equal((await call('billing/orders/'+order.id,null,second)).status,404);
  assert.equal(requests.length,3);
  const discount = requests[1][1], session = requests[2][1];
  assert.equal(discount.duration,'once');
  assert.equal(discount.max_redemptions,1);
  assert.equal(discount.amount,200);
  assert.equal(session.discount_code,discount.code);
  assert.match(discount.code,/^[A-Z0-9]{1,14}$/);
  assert.notEqual(discount.code,coupon.code);
  assert.equal(session.request_id,order.id);
  assert.equal((await checkout(second)).status,409);
  assert.equal((await call('billing/admin/coupons/'+coupon.id,null,admin,'DELETE')).status,409);
  assert.equal((await call('billing/admin/orders/'+order.id+'/confirm',{},admin)).status,409);
  assert.equal((await call('billing/orders/'+order.id+'/cancel',{},second)).status,404);
  await call('billing/admin/coupons/'+coupon.id,{active:0},admin,'PUT');
  const receipt = {status:'paid',amount:999,currency:'USD',amount_paid:799,amount_due:799,discount_amount:200,discount:'dis_1',product:product.id,transaction:'tx_1'};
  const event = {id:'ch_1',request_id:order.id,product,subscription:sub,order:receipt};
  assert.equal((await hook('checkout.completed',event,false)).status,400);
  for (const change of [{amount_paid:20},{currency:'CNY'},{discount:'wrong'},{product:'wrong'},{status:'pending'}]) {
    assert.equal((await hook('checkout.completed',{...event,order:{...receipt,...change}})).status,400);
  }
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
  for(let i=0;i<2;i++) assert.equal((await hook('checkout.completed',event)).status,200);
  assert.equal((await call('billing/orders/'+order.id+'/cancel',{},buyer)).status,409);
  assert.equal((await call('pro/status',null,buyer)).body.expires_at,expiry);
  assert.equal((await call('pro/status',null,second)).body.active,false);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count,1);
  const renew = {...sub,current_period_end_date:new Date(expiry+365*86400000).toISOString(),
    last_transaction:{id:'tx_2',status:'paid',amount_paid:999,currency:'USD',subscription:sub.id}};
  for(let i=0;i<2;i++) assert.equal((await hook('subscription.paid',renew)).status,200);
  const refund = (id,amount,paid)=>hook('refund.created',{status:'succeeded',refund_amount:amount,transaction:{id,amount_paid:paid}});
  await refund('tx_1',799,799);
  await refund('tx_2',100,999);
  assert.equal((await call('pro/status',null,buyer)).body.expires_at,expiry+365*86400000);
  await refund('tx_2',999,999);
  await hook('checkout.completed',event);
  await hook('subscription.paid',renew);
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count,1);
});

test('provider failure releases the slot, and a coupon expires before checkout',async()=>{
  const {env,checkout,sql,second} = await fixture();
  const original = env.CREEM_FETCH;
  env.CREEM_FETCH = async()=>Response.json({...product,price:1000});
  assert.equal((await checkout()).status,409);
  env.CREEM_FETCH=original;
  assert.equal((await checkout(second)).status,201);
  sql.exec('UPDATE promo_coupons SET expires_at=1');
  assert.equal((await checkout()).status,400);
});

test('pending reservations expire, a different buyer can claim the last use, and retries cannot spend it twice',async()=>{
  const {call,sql,buyer,second,checkout,env} = await fixture();
  const first = await checkout();
  const quote = ()=>call('billing/quote',{currency:'USD',coupon_code:'SAVE20'},second);
  assert.equal((await quote()).status,409);
  sql.exec('UPDATE pro_orders SET reserved_until=1');
  assert.equal((await quote()).status,200);
  assert.equal((await call('billing/orders/'+first.body.order.id,null,buyer)).body.order.checkout_url,null);
  env.CREEM_FETCH = async url => Response.json(url.includes('products?')?product:
    url.endsWith('discounts')?{id:'dis_2'}:{id:'ch_2',checkout_url:'https://www.creem.io/checkout/mock2'});
  assert.equal((await checkout(second)).status,201);
  assert.equal((await checkout(buyer)).status,409);
});

test('refund before checkout cannot be replayed to activate a subscription',async()=>{
  const {call,buyer,hook,checkout,sql} = await fixture();
  const {body:{order}} = await checkout();
  await hook('refund.created',{status:'succeeded',refund_amount:799,transaction:{id:'tx_1',amount_paid:799}});
  const receipt = {status:'paid',amount:999,currency:'USD',amount_paid:799,amount_due:799,discount_amount:200,discount:'dis_1',product:product.id,transaction:'tx_1'};
  const subscription = {id:'sub_1',product:product.id,current_period_end_date:new Date(Date.now()+86400000).toISOString()};
  const event = {id:'ch_1',request_id:order.id,product,subscription,order:receipt};
  assert.equal((await hook('checkout.completed',event)).status,200);
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
  await hook('checkout.completed',event);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count,1);
  assert.equal(sql.prepare('SELECT status FROM pro_orders').get().status,'refunded');
});

const passProduct = {...product,id:'prod_6ysVfysAbK0bvDixxKJjTq',billing_type:'onetime',billing_period:'once'};
async function passFixture() {
  const ctx = await fixture();
  const calls = [];
  let serial = 0;
  ctx.env.CREEM_FETCH = async (url,options)=>{
    const body = options.body && JSON.parse(options.body);
    calls.push({url,method:options.method,body});
    if (options.method === 'DELETE') return new Response(null,{status:204});
    if (url.includes('products?')) return Response.json(passProduct);
    if (url.endsWith('/discounts')) return Response.json({id:'dis_'+(serial+1)});
    return Response.json({id:'ch_'+(++serial),checkout_url:'https://www.creem.io/checkout/'+serial});
  };
  const buy = (user=ctx.buyer)=>ctx.call('billing/checkout',{plan:'pro_pass',currency:'USD',coupon_code:'SAVE20'},user);
  const cancel = (order,user=ctx.buyer)=>ctx.call('billing/orders/'+order.id+'/cancel',{},user);
  const settle = (order,i=1,override={})=>ctx.hook('checkout.completed',{
    id:'ch_'+i,request_id:order.id,product:passProduct,
    order:{product:passProduct.id,transaction:'tran_'+i,status:'paid',currency:'USD',amount:999,
      amount_due:799,amount_paid:799,discount_amount:200,discount:'dis_'+i,...override}
  });
  return {...ctx,calls,buy,cancel,settle};
}

test('annual pass uses a separate product, no subscription, one 365-day grant and idempotent refund',async()=>{
  const {buy,settle,calls,hook,call,buyer,checkout}=await passFixture();
  const start = Date.now();
  const {body:{order}}=await buy();
  assert.equal(order.plan,'pro_pass');
  assert.deepEqual(calls[1].body.applies_to_products,[passProduct.id]);
  assert.equal(calls[2].body.product_id,passProduct.id);
  assert.equal((await checkout()).status,409);
  assert.equal((await settle(order,1,{product:product.id})).status,400);
  assert.equal((await settle(order)).status,200);
  const access=async()=>(await call('pro/status',null,buyer)).body;
  const expiry=(await access()).expires_at;
  assert.ok(expiry>=start+365*86400000 && expiry<=Date.now()+365*86400000);
  await settle(order);
  assert.equal((await access()).expires_at,expiry);
  assert.equal((await call('billing/checkout',{plan:'pro_pass'},buyer)).status,409);
  await hook('refund.created',{status:'succeeded',refund_amount:799,transaction:{id:'tran_1',amount_paid:799}});
  await settle(order);
  assert.equal((await access()).active,false);
});

test('cancel revokes private discount, releases slot and preserves late settlement without double redemption',async()=>{
  const {buy,cancel,settle,calls,sql,second,buyer,call}=await passFixture();
  const {body:{order}}=await buy();
  assert.equal((await cancel(order,second)).status,404);
  assert.equal((await cancel(order)).status,200);
  assert.equal((await cancel(order)).status,200);
  assert.equal(calls.length,4);
  assert.equal(calls[3].method,'DELETE');
  assert.ok(calls[3].url.endsWith('/discounts/dis_1/delete'));
  const canceled=(await call('billing/orders/'+order.id,null,buyer)).body.order;
  assert.equal(canceled.status,'canceled');
  assert.equal(canceled.checkout_url,null);
  const next=(await buy(second)).body.order;
  assert.equal((await settle(order)).status,200);
  assert.equal((await settle(next,2)).status,200);
  for(const user of [buyer,second]) assert.equal((await call('pro/status',null,user)).body.active,true);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count,1);
});

test('verified full-price late receipt after cancellation is granted without spending the coupon',async()=>{
  const {buy,cancel,settle,sql}=await passFixture();
  const {body:{order}}=await buy();
  await cancel(order);
  assert.equal((await settle(order,1,{amount_due:999,amount_paid:999,discount_amount:0,discount:null})).status,200);
  assert.equal(sql.prepare('SELECT final_amount FROM pro_orders').get().final_amount,999);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count,0);
});

test('an ordinary subscription can be canceled before payment, invalid products and CNY are rejected',async()=>{
  const {call,buyer}=await fixture();
  const first=await call('billing/checkout',{plan:'pro_annual'},buyer);
  assert.equal(first.status,201);
  assert.equal((await call('billing/orders/'+first.body.order.id+'/cancel',{},buyer)).status,200);
  assert.equal((await call('billing/checkout',{plan:'unknown'},buyer)).status,400);
  assert.equal((await call('billing/checkout',{currency:'CNY'},buyer)).status,400);
});

test('only the platform can cancel across accounts, a failed withdrawal keeps the order pending', async()=>{
  const {buy,env,call,second,sql}=await passFixture();
  const {body:{order}}=await buy();
  const cancel = actor => call('billing/admin/orders/'+order.id+'/cancel',{},actor);
  assert.equal((await cancel(second)).status,403);
  const provider=env.CREEM_FETCH;
  env.CREEM_FETCH=async()=>new Response(null,{status:503});
  assert.equal((await cancel(admin)).status,502);
  assert.equal(sql.prepare('SELECT status FROM pro_orders').get().status,'pending');
  env.CREEM_FETCH=provider;
  assert.equal((await cancel(admin)).status,200);
  assert.equal(sql.prepare('SELECT status FROM pro_orders').get().status,'canceled');
});

test('split refunds in buyer currency are deduplicated, reverse access at full amount and survive replay', async()=>{
  const {buy,settle,buyer,call,hook,sql}=await passFixture();
  const {body:{order}}=await buy();
  assert.equal((await settle(order)).status,200);
  const refund=(id,amount)=>hook('refund.created',{id,status:'succeeded',refund_amount:amount,refund_currency:'CNY',
    transaction:{id:'tran_1',currency:'CNY',amount_paid:5800}});
  for(let i=0;i<2;i++) assert.equal((await refund('ref_a',3000)).status,200);
  assert.equal((await call('backups',null,buyer)).status,200);
  await refund('ref_b',2800);
  await settle(order);
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
  assert.equal((await call('backups',null,buyer)).status,403);
  assert.equal((await call('pro/links/check',{ids:[1]},buyer)).status,403);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM creem_refunds').get().n,2);
  assert.equal((await call('billing/orders',null,buyer)).body.data.length,0);
  assert.equal((await call('billing/admin/orders',null,admin)).body.data[0].status,'refunded');
});

test('transaction already used by a different order cannot mutate a second account', async()=>{
  const {buy,settle,cancel,second,call}=await passFixture();
  const first=(await buy()).body.order;
  await cancel(first);
  const next=(await buy(second)).body.order;
  await settle(first);
  assert.equal((await settle(next,2,{transaction:'tran_1'})).status,409);
  assert.equal((await call('pro/status',null,second)).body.active,false);
  assert.equal((await call('billing/orders/'+next.id,null,second)).body.order.status,'pending');
  assert.equal((await settle(next,2)).status,200);
});

test('interrupted checkout creation withdraws the private discount and releases the slot',async()=>{
  const {buy,env,calls,sql,second}=await passFixture();
  const provider=env.CREEM_FETCH;
  env.CREEM_FETCH=(url,options)=>url.endsWith('/checkouts')?Response.json({}, {status:502}):provider(url,options);
  assert.equal((await buy()).status,502);
  assert.equal(calls.at(-1).method,'DELETE');
  assert.equal(sql.prepare('SELECT status FROM pro_orders').get().status,'canceled');
  env.CREEM_FETCH=provider;
  assert.equal((await buy(second)).status,201);
});

test('expired checkout settled at full price before any browser refresh consumes no coupon',async()=>{
  const {buy,settle,sql,buyer,call}=await passFixture();
  const order=(await buy()).body.order;
  sql.exec('UPDATE pro_orders SET reserved_until=1');
  assert.equal((await settle(order,1,{amount_paid:999,amount_due:999,discount:null,discount_amount:0})).status,200);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count,0);
  assert.equal((await call('pro/status',null,buyer)).body.active,true);
});

test('checkout retries, double clicks and order history always resolve to one actionable pending order',async()=>{
  const {buy,sql,buyer,call,calls}=await passFixture();
  const attempts=await Promise.all([buy(),buy()]);
  assert.equal(attempts.filter(r=>r.status===201).length,1);
  const order=attempts.find(r=>r.status===201).body.order;
  for (const result of attempts) {
    if (result.status !== 409) assert.equal(result.body.order.id,order.id);
  }
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM pro_orders').get().n,1);
  assert.equal((await buy()).body.order.id,order.id);
  assert.equal(calls.filter(c=>c.url.endsWith('/checkouts')).length,1);
  for(let i=0;i<40;i++) sql.prepare("INSERT INTO pro_orders(id,tenant_id,currency,base_amount,final_amount,provider,status,created_at,updated_at) VALUES(?,2,'USD',999,999,'creem','canceled',?,1)").run('OLD'+i,Date.now()+i);
  const history=await call('billing/orders',null,buyer);
  assert.deepEqual(history.body.data.map(r=>r.id),[order.id]);
  assert.ok((await call('billing/orders/'+order.id,null,buyer)).body.order.checkout_url);
});

test('renewal after a refund uses its own period, refunding it preserves an independent lifetime grant',async()=>{
  const {call,checkout,hook,buyer,sql}=await fixture();
  const {body:{order}}=await checkout();
  const sub={id:'sub_1',product,current_period_end_date:new Date(Date.now()+86400000).toISOString(),metadata:{order_id:order.id}};
  const receipt={status:'paid',amount:999,currency:'USD',amount_paid:799,amount_due:799,discount_amount:200,discount:'dis_1',product:product.id,transaction:'first'};
  const event={id:'ch_1',request_id:order.id,status:'completed',product,subscription:sub,order:receipt};
  const refund=(id,paid)=>hook('refund.created',{status:'succeeded',refund_amount:paid,transaction:{id,amount_paid:paid}});
  assert.equal((await hook('subscription.paid',sub)).status,503);
  assert.equal((await hook('checkout.completed',event)).status,200);
  await refund('first',799);
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
  const next={...sub,current_period_end_date:new Date(Date.now()+365*86400000).toISOString(),
    last_transaction:{id:'renew',type:'invoice',amount:999,amount_paid:999,currency:'USD',status:'paid',subscription:sub.id}};
  for(const invalid of [{currency:'CNY'},{amount_paid:1},{subscription:'other'}]) {
    assert.equal((await hook('subscription.paid',{...next,last_transaction:{...next.last_transaction,...invalid}})).status,400);
  }
  assert.equal((await hook('subscription.paid',next)).status,200);
  assert.equal((await call('pro/status',null,buyer)).body.expires_at,Date.parse(next.current_period_end_date));
  await call('pro/admin/entitlements/2',{expires_at:null},admin,'PUT');
  await refund('renew',999);
  assert.equal(sql.prepare("SELECT count(*) n FROM creem_payments WHERE refunded=0").get().n,0);
  assert.equal((await call('pro/status',null,buyer)).body.active,true);
  assert.equal((await call('pro/status',null,buyer)).body.expires_at,null);
});

test('a late payment blocks continuing another open checkout, but the unpaid order can still be canceled', async()=>{
  const {buy,cancel,settle,call,buyer}=await passFixture();
  const first=(await buy()).body.order;
  await cancel(first);
  const replacement=(await buy()).body.order;
  assert.equal((await settle(first)).status,200);
  assert.equal((await call('billing/orders/'+replacement.id,null,buyer)).body.order.checkout_url,null);
  assert.equal((await buy()).status,409);
  assert.equal((await cancel(replacement)).status,200);
  assert.equal((await call('pro/status',null,buyer)).body.active,true);
});

test('failed and partial refunds do not revoke access, a signed cumulative full refund does', async()=>{
  const {buy,settle,call,hook,buyer}=await passFixture();
  const order=(await buy()).body.order;
  await settle(order,1,{fx_currency:'CNY',fx_amount_paid:5800});
  const refund={id:'ref_1',status:'succeeded',refund_amount:100,refund_currency:'CNY',
    transaction:{id:'tran_1',amount_paid:5800,refunded_amount:5800,currency:'CNY'}};
  assert.equal((await hook('refund.created',{...refund,status:'failed'})).status,200);
  assert.equal((await hook('refund.created',refund,false)).status,400);
  assert.equal((await hook('refund.created',{...refund,refund_currency:'USD'})).status,400);
  assert.equal((await call('pro/status',null,buyer)).body.active,true);
  await hook('refund.created',refund);
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
});

test('a checkout interrupted before a session was saved releases its coupon after the creation timeout',async()=>{
  const {buy,call,sql,buyer,second}=await passFixture();
  const {body:{order}}=await buy();
  sql.prepare('UPDATE pro_orders SET created_at=?,provider_session_id=NULL,checkout_url=NULL WHERE id=?').run(Date.now()-91000,order.id);
  assert.equal((await call('billing/orders/'+order.id,null,buyer)).body.order.status,'expired');
  assert.equal((await buy(second)).status,201);
});
