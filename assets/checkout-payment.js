'use strict';

// Sends the checkout details to our server, which prices the order from the catalog. With Stripe
// connected the server answers with Stripe's payment page and the customer pays there; the bag is
// only cleared on the thank-you page once Stripe confirms payment. Without Stripe the server places
// the order straight away (no charge). storeState.checkout comes from ordersLive in
// _generator/site/commerce-config.mjs.
const checkoutPayment = {
  isAvailable() {
    return storeState.checkout===true;
  },

  async mount(element,order) {
    const response=await fetch('/api/place-order',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(order)
    });
    const result=await response.json().catch(()=>({}));
    if (!response.ok || !result.ok) throw Error(result.error||'We couldn’t start your payment. Please try again.');
    if (result.redirect) {
      location.assign(result.redirect);
      return {destroy(){}, async cancel(){return {returnUrl:'/checkout/'};}};
    }
    try {sessionStorage.setItem('atn_last_order',JSON.stringify(result.order));} catch {}
    bag=[]; saveBag(); setWelcomeOffer(false);
    location.assign('/checkout/complete/');
    return {destroy(){}, async cancel(){return {returnUrl:'/checkout/complete/'};}};
  }
};
