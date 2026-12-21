// The restored window keeps project selection available. The OS maximizes it;
// the renderer switches layout at viewport breakpoints without changing state.
export function trackerWindowLayout({signedIn=false,compact=false,taskSelection=false,workNotes=false}={}) {
  if(!signedIn)return {compact:false,width:400,height:450};
  return {compact,width:356,height:258+(taskSelection?51:0)+(workNotes?51:0)};
}
