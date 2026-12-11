package com.bluegrain.narrivoy

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import java.util.Date

internal fun openPlaySubscriptions(context:Context,productId:String?){
 val list=Uri.parse("https://play.google.com/store/account/subscriptions")
 val url=productId?.let{
  list.buildUpon().appendQueryParameter("sku",it).appendQueryParameter("package",context.packageName).build()
 } ?: list
 try {
  context.startActivity(Intent(Intent.ACTION_VIEW,url).setPackage("com.android.vending"))
 }catch(_:ActivityNotFoundException){
  context.startActivity(Intent(Intent.ACTION_VIEW,url))
 }
}

@Composable internal fun MembershipSettings(
 wallet:WalletStatus?, prices:Map<String,String>, signedIn:Boolean, enabled:Boolean,
 onSignIn:()->Unit, onChoose:(ShopProduct)->Unit, onManage:(String?)->Unit, modifier:Modifier=Modifier
){
 val current=wallet?.currentMembership
 val until=wallet?.memberUntil?.takeIf{it>0}?.let{DateFormat.getMediumDateFormat(LocalContext.current).format(Date(it))}
 val free=wallet!=null && current==null && until==null
 val active=current?.status=="active"
 val nextCredits=current?.nextCredits
 val manageProductId=current?.productId?.takeIf{nextCredits==null && until!=null}
 Column(modifier,verticalArrangement=Arrangement.spacedBy(12.dp)){
  Text(when {
   current!=null->stringResource(R.string.membership_credit_plan,current.credits)
   free->stringResource(R.string.membership_free)
   until!=null->stringResource(R.string.membership_paid)
   else->stringResource(R.string.membership_your_plan)
  },style=MaterialTheme.typography.titleLarge)
  val detail=when {
   !signedIn->stringResource(R.string.membership_sign_in)
   wallet==null->stringResource(R.string.membership_status_unavailable)
   free->stringResource(R.string.membership_free_help)
   current?.status=="ending" && until!=null->stringResource(R.string.membership_ending,until)
   current?.status=="pending"->stringResource(R.string.payment_pending)
   current?.status=="billing"->stringResource(R.string.membership_billing_attention)
   active && nextCredits!=null && until!=null->stringResource(R.string.membership_change_scheduled,nextCredits,until)
   active && until!=null->stringResource(R.string.membership_renewal,until)
   else->null
  }
  detail?.let{Text(it,style=MaterialTheme.typography.bodyMedium)}
  if(!signedIn)Button(onClick=onSignIn,enabled=enabled){Text(stringResource(R.string.sign_in))}

  if(wallet!=null && (free || (active && nextCredits==null))){
   HorizontalDivider()
   Text(stringResource(if(free)R.string.membership_monthly_plans else R.string.membership_change_plan),style=MaterialTheme.typography.titleMedium)
   Text(stringResource(if(free)R.string.membership_plan_benefits else R.string.membership_change_help),style=MaterialTheme.typography.bodyMedium)
   val otherPlans=wallet.memberships.filter{it.id!=current?.productId}
   for(plan in otherPlans){
    val price=prices[plan.id]?:continue
    OutlinedButton(onClick={onChoose(plan)},enabled=enabled){
     Text(stringResource(if(free)R.string.membership_join_plan else R.string.membership_choose_plan,plan.credits,price))
    }
   }
   if(otherPlans.none{it.id in prices})Text(stringResource(R.string.membership_prices_unavailable),style=MaterialTheme.typography.bodyMedium)
  }

  if(until!=null && current?.status!="ending"){
   HorizontalDivider()
   Text(stringResource(R.string.membership_switch_free),style=MaterialTheme.typography.titleMedium)
   Text(stringResource(R.string.membership_switch_free_help),style=MaterialTheme.typography.bodyMedium)
   OutlinedButton(onClick={onManage(manageProductId)}){
    Text(stringResource(R.string.membership_cancel_play))
   }
  }else{
   TextButton(onClick={onManage(manageProductId)}){
    Text(stringResource(R.string.membership_manage_play))
   }
  }
 }
}
