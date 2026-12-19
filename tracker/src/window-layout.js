// Content sizes exclude the native title bar. Idle review is a separate window.
export function trackerWindowLayout({signedIn=false,compact=false,taskSelection=false,workNotes=false}={}) {
  if(!signedIn)return {compact:false,width:400,height:450};
  if(compact)return {compact:true,width:334,height:218};
  return {compact:false,width:356,height:253+(taskSelection?54:0)+(workNotes?54:0)};
}
