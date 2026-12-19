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
  assert.equal((await call('billing/orders/'+order.id+'/cancel',{},buyer)).status,409);
  await call('billing/admin/coupons/'+coupon.id,{active:0},admin,'PUT');
  const receipt = {status:'paid',amount:999,currency:'USD',amount_paid:799,amount_due:799,discount_amount:200,discount:'dis_1',product:product.id,transaction:'tx_1'};
  const event = {id:'ch_1',request_id:order.id,product,subscription:sub,order:receipt};
  assert.equal((await hook('checkout.completed',event,false)).status,400);
  for (const change of [{amount_paid:20},{currency:'CNY'},{discount:'wrong'},{product:'wrong'},{status:'pending'}]) {
    assert.equal((await hook('checkout.completed',{...event,order:{...receipt,...change}})).status,400);
  }
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
  for(let i=0;i<2;i++) assert.equal((await hook('checkout.completed',event)).status,200);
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
  const {call,buyer,hook,checkout} = await fixture();
  const {body:{order}} = await checkout();
  await hook('refund.created',{status:'succeeded',refund_amount:799,transaction:{id:'tx_1',amount_paid:799}});
  const receipt = {status:'paid',amount:999,currency:'USD',amount_paid:799,amount_due:799,discount_amount:200,discount:'dis_1',product:product.id,transaction:'tx_1'};
  const subscription = {id:'sub_1',product:product.id,current_period_end_date:new Date(Date.now()+86400000).toISOString()};
  const event = {id:'ch_1',request_id:order.id,product,subscription,order:receipt};
  assert.equal((await hook('checkout.completed',event)).status,200);
  assert.equal((await call('pro/status',null,buyer)).body.active,false);
});
