'use strict';

// Card payment on our own checkout page. Our server prices the order and creates a Stripe
// PaymentIntent; Stripe's card fields (the Payment Element, in a secure frame from js.stripe.com)
// appear in the payment box, and the customer pays there. Card numbers go straight to Stripe and never
// touch ATN's server. The bag is only cleared on the thank-you page once Stripe confirms payment.
// Without Stripe on the server, the order is placed straight away with no charge.
// storeState.checkout comes from ordersLive in _generator/site/commerce-config.mjs.
let stripeLoading=null;
function loadStripe() {
  if (window.Stripe) return Promise.resolve();
  stripeLoading=stripeLoading||new Promise((done,fail)=>{
    const script=document.createElement('script');
    script.src='https://js.stripe.com/v3/';
    script.onload=done;
    script.onerror=()=>{stripeLoading=null; fail(Error('The secure card form couldn’t load. Check your connection and try again.'));};
    document.head.append(script);
  });
  return stripeLoading;
}

const cardAppearance=()=>({
  theme:'flat',
  variables:{
    fontFamily:'"DM Sans", Arial, sans-serif',fontSizeBase:'16px',borderRadius:'0px',spacingUnit:'4px',
    colorPrimary:'#171715',colorText:'#171715',colorTextSecondary:'#52514a',colorBackground:'#ffffff',colorDanger:'#a32420'
  },
  rules:{
    '.Input':{border:'1px solid #52514a',boxShadow:'none',padding:'11px 10px'},
    '.Input:focus':{border:'1px solid #171715',boxShadow:'0 0 0 3px #f4ef42',outline:'none'},
    '.Input--invalid':{border:'1px solid #a32420'},
    '.Label':{fontWeight:'600',color:'#171715',marginBottom:'6px'},
    '.Tab':{border:'1px solid #52514a',boxShadow:'none'},
    '.Tab--selected':{border:'1px solid #171715',boxShadow:'0 0 0 2px #171715'}
  }
});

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

    if (!result.payment) {
      try {sessionStorage.setItem('atn_last_order',JSON.stringify(result.order));} catch {}
      bag=[]; saveBag(); setWelcomeOffer(false);
      location.assign('/checkout/complete/');
      return {destroy(){}, async cancel(){return {returnUrl:'/checkout/complete/'};}};
    }

    await loadStripe();
    const {clientSecret,publishableKey,amount}=result.payment;
    const stripe=Stripe(publishableKey);
    const elements=stripe.elements({
      clientSecret,appearance:cardAppearance(),
      fonts:[{family:'DM Sans',src:`url(${location.origin}/assets/fonts/atn-4.woff2)`,weight:'400 800'}]
    });
    const card=elements.create('payment',{
      layout:'tabs',
      // Name, email and phone come from the checkout form above, so Stripe doesn't ask again.
      fields:{billingDetails:{name:'never',email:'never',phone:'never'}},
      business:{name:'Above The Norm'}
    });
    const total='$'+(amount/100).toFixed(2);
    element.innerHTML=`<div id="card-element"></div>
      <button type="button" class="button dark checkout-pay" id="checkout-pay" disabled>Pay ${total}</button>
      <p role="status" id="checkout-pay-status">Loading the secure card form…</p>
      <p class="checkout-secure-note">Payments are processed securely by Stripe. ATN never sees or stores your card number.</p>`;
    const pay=element.querySelector('#checkout-pay'), status=element.querySelector('#checkout-pay-status');
    card.on('ready',()=>{pay.disabled=false; status.textContent='';});
    card.on('loaderror',()=>{status.textContent='The card form couldn’t load. Refresh the page and try again.';});
    card.mount(element.querySelector('#card-element'));
    const done=new URL('/checkout/complete/',location.origin);

    pay.addEventListener('click',async ()=>{
      pay.disabled=true;
      status.textContent='Processing your payment…';
      const {error,paymentIntent}=await stripe.confirmPayment({
        elements,redirect:'if_required',
        confirmParams:{
          return_url:done.href,
          payment_method_data:{billing_details:{name:order.name,email:order.email,phone:order.phone}}
        }
      });
      if (error) {
        status.textContent=error.message||'Your payment didn’t go through. Check your details or try another card.';
        pay.disabled=false;
        return;
      }
      // Payments that need no extra step land here; the rest come back from the bank's page to return_url.
      done.searchParams.set('payment_intent',paymentIntent.id);
      done.searchParams.set('payment_intent_client_secret',clientSecret);
      location.assign(done.href);
    });

    return {
      destroy(){card.destroy();},
      async cancel(){return {};}
    };
  }
};
