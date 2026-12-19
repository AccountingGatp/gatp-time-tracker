// Window sizes are content-area sizes. Keep the timer legible at small sizes,
// and allow the expanded form to grow as optional administrator fields appear.
export function trackerWindowLayout({signedIn=false,compact=false,taskSelection=false,workNotes=false,reviewingIdle=false}={}) {
  if (!signedIn) return {compact:false,width:400,height:450};
  if (reviewingIdle) return {compact:false,width:430,height:460};
  if (compact) return {compact:true,width:360,height:260};
  return {compact:false,width:410,height:350+(taskSelection?62:0)+(workNotes?62:0)};
}
