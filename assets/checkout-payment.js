'use strict';

// Card payment on our own checkout page. Stripe's card fields (the Payment Element, in a secure frame
// from js.stripe.com) show as soon as checkout opens. When the customer clicks Pay, our server prices
// the order and creates a Stripe PaymentIntent for that exact amount, and the card is charged against
// it. Card numbers go straight to Stripe and never touch ATN's server. The bag is only cleared on the
// thank-you page once Stripe confirms payment. Without Stripe on the server, Pay places the order
// straight away with no charge. storeState.checkout comes from ordersLive in commerce-config.mjs.
let stripeLoading=null;
function loadStripe() {
  if (window.Stripe) return Promise.resolve();
  stripeLoading=stripeLoading||new Promise((done,fail)=>{
    const script=document.createElement('script');
    script.src='https://js.stripe.com/v3/';
    script.onload=done;
    script.onerror=()=>{stripeLoading=null; fail(Error('The secure card form couldn’t load. Check your connection and refresh the page.'));};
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

async function postJson(url,body) {
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json().catch(()=>({}));
  if (!response.ok || !result.ok) throw Error(result.error||'We couldn’t complete your payment. Please try again.');
  return result;
}

// Places an order with no payment (only when Stripe isn't set up on the server).
async function placeUnpaid(order) {
  const result=await postJson('/above-the-norm/api/place-order',order);
  try {sessionStorage.setItem('atn_last_order',JSON.stringify(result.order));} catch {}
  bag=[]; saveBag(); setWelcomeOffer(false);
  location.assign('/above-the-norm/checkout/complete/');
}

const checkoutPayment = {
  isAvailable() {
    return storeState.checkout===true;
  },

  // Shows the card fields in element. Returns {card, update(amountCents), pay(order)}; card is false
  // when the server takes orders without payment.
  async prepare(element,amount) {
    const config=await postJson('/above-the-norm/api/payment-config',{});
    if (!config.publishableKey) return {card:false, update(){}, pay:placeUnpaid};
    await loadStripe();
    const stripe=Stripe(config.publishableKey);
    const elements=stripe.elements({
      mode:'payment',currency:'usd',amount,paymentMethodTypes:['card'],appearance:cardAppearance(),
      fonts:[{family:'DM Sans',src:`url(${location.origin}/above-the-norm/assets/fonts/atn-4.woff2)`,weight:'400 800'}]
    });
    const card=elements.create('payment',{
      layout:'tabs',
      // Name, email and phone come from the checkout form, so Stripe doesn't ask again.
      fields:{billingDetails:{name:'never',email:'never',phone:'never'}},
      business:{name:'Above The Norm'},
      // Cards only: no Apple Pay, Google Pay or Link buttons.
      wallets:{applePay:'never',googlePay:'never',link:'never'}
    });
    element.innerHTML='<div id="card-element"></div><p class="checkout-secure-note">Payments are processed securely by Helcim. ATN never sees or stores your card number.</p>';
    const ready=new Promise((done,fail)=>{
      card.on('ready',done);
      card.on('loaderror',()=>fail(Error('The card form couldn’t load. Refresh the page and try again.')));
    });
    card.mount(element.querySelector('#card-element'));
    await ready;

    return {
      card:true,
      update(next) { if (next>0) elements.update({amount:next}); },
      async pay(order) {
        // Checks the card fields first, so nothing is created on the server for an incomplete card.
        const checked=await elements.submit();
        if (checked.error) throw Error(checked.error.message);
        const {payment}=await postJson('/above-the-norm/api/place-order',order);
        const done=new URL('/above-the-norm/checkout/complete/',location.origin);
        const {error,paymentIntent}=await stripe.confirmPayment({
          elements,clientSecret:payment.clientSecret,redirect:'if_required',
          confirmParams:{
            return_url:done.href,
            payment_method_data:{billing_details:{name:order.name,email:order.email,phone:order.phone}}
          }
        });
        if (error) throw Error(error.message||'Your payment didn’t go through. Check your details or try another card.');
        // Payments that need no extra step land here; the rest come back from the bank's page to return_url.
        done.searchParams.set('payment_intent',paymentIntent.id);
        done.searchParams.set('payment_intent_client_secret',payment.clientSecret);
        location.assign(done.href);
        await new Promise(()=>{});
      }
    };
  }
};
