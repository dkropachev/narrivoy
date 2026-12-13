package com.bluegrain.narrivoy

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private enum class SettingsPage { Tabs, Credits, Membership }

@Composable
fun BooksFamilyScreen(
 model:ReaderModel,api:BooksApi,billing:BillingGateway,accountId:String?,wallet:WalletStatus?,
 startAtCredits:Boolean,onRefreshWallet:suspend ()->Unit,onRefreshAccess:suspend ()->Unit,
 onRestore:()->Unit,onSignIn:()->Unit,onDeleteAccount:suspend ()->Unit,onClose:()->Unit
){
 val state by model.ui.collectAsStateWithLifecycle()
 val context=LocalContext.current
 val activity=LocalActivity.current as? ComponentActivity
 val uriHandler=LocalUriHandler.current
 val scope=rememberCoroutineScope()
 var tab by rememberSaveable{mutableIntStateOf(if(startAtCredits)1 else 0)}
 var page by rememberSaveable{mutableStateOf(if(startAtCredits)SettingsPage.Credits else SettingsPage.Tabs)}
 var confirmDeletion by remember(accountId){mutableStateOf(false)}
 var busy by remember{mutableStateOf(false)}
 var error by remember{mutableStateOf<String?>(null)}
 var family by remember(accountId){mutableStateOf<FamilySummary?>(null)}
 var familyLoaded by remember(accountId){mutableStateOf(accountId==null)}
 var invite by remember{mutableStateOf<FamilyInvite?>(null)}
 var refresh by remember{mutableIntStateOf(0)}
 val online=BuildConfig.BACKEND_URL.isNotBlank()&&canAuthenticate
 val enabled=online&&!busy&&!state.busy
 fun back(){
  error=null
  if(startAtCredits||page==SettingsPage.Tabs)onClose() else page=SettingsPage.Tabs
 }
 BackHandler(enabled=page!=SettingsPage.Tabs){back()}
 fun task(block:suspend ()->Unit){
  scope.launch{
   busy=true;error=null
   try{block()}catch(e:CancellationException){throw e}catch(e:Exception){
    error=e.message?:context.getString(R.string.operation_failed)
   }finally{busy=false}
  }
 }
 LaunchedEffect(accountId,refresh,tab,page){
  if(!online||accountId==null)return@LaunchedEffect
  val openingFamily=page==SettingsPage.Tabs&&tab==0
  if(!openingFamily&&page==SettingsPage.Tabs)return@LaunchedEffect
  busy=true;error=null
  try{
   if(openingFamily){
    familyLoaded=false
    family=api.family()
    familyLoaded=true
   }else onRefreshWallet()
  }catch(e:CancellationException){throw e}catch(e:Exception){
   error=e.message?:context.getString(R.string.operation_failed)
  }finally{busy=false}
 }
 val products=when(page){
  SettingsPage.Credits->wallet?.creditPacks.orEmpty()
  SettingsPage.Membership->wallet?.memberships.orEmpty()
  SettingsPage.Tabs->emptyList()
 }
 var prices by remember(products,refresh){mutableStateOf<Map<String,String>>(emptyMap())}
 var pricesLoading by remember(products,refresh){mutableStateOf(products.isNotEmpty())}
 LaunchedEffect(products,refresh){
  for(product in products){
   try{
    billing.price(product)?.let{prices=prices+(product.id to it)}
   }catch(e:CancellationException){throw e}catch(_:Exception){/* Other offers can remain available. */}
  }
  pricesLoading=false
 }
 if(confirmDeletion){
  AlertDialog(onDismissRequest={confirmDeletion=false},title={Text(stringResource(R.string.delete_account))},
   text={Text(stringResource(R.string.delete_account_confirm))},
   confirmButton={TextButton(onClick={confirmDeletion=false;task{onDeleteAccount()}},enabled=!busy&&!state.busy){
    Text(stringResource(R.string.delete_account),color=MaterialTheme.colorScheme.error)
   }},
   dismissButton={TextButton(onClick={confirmDeletion=false}){Text(stringResource(R.string.cancel))}})
 }
 Surface(color=Paper,modifier=Modifier.fillMaxSize().testTag("books-family-screen")){
  Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)){
   Row(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=4.dp),verticalAlignment=Alignment.CenterVertically){
    TextButton(onClick=::back){Text(stringResource(when{
     startAtCredits->R.string.membership_back_shop
     page!=SettingsPage.Tabs->R.string.membership_back_preferences
     else->R.string.back_reading
    }))}
    Spacer(Modifier.weight(1f))
    if(online&&(page!=SettingsPage.Tabs||tab==0))TextButton(onClick={refresh++},enabled=enabled){Text(stringResource(R.string.refresh))}
   }
   Text(stringResource(when(page){
    SettingsPage.Tabs->R.string.books_family
    SettingsPage.Credits->R.string.credits_title
    SettingsPage.Membership->R.string.membership_title
   }),Modifier.padding(horizontal=24.dp,vertical=12.dp),style=MaterialTheme.typography.headlineLarge,fontFamily=FontFamily.Serif)
   if(busy||state.busy)LinearProgressIndicator(Modifier.fillMaxWidth())
   error?.let{Text(it,Modifier.padding(24.dp),color=MaterialTheme.colorScheme.error)}
   state.message?.let{message->ReaderMessage(message){model.message(null)}}
   when(page){
    SettingsPage.Membership->MembershipSettings(wallet,prices,accountId!=null,enabled,onSignIn,
     onChoose={plan->
      if(accountId!=null && wallet!=null)task{
       val latest=api.wallet()
       if(latest.isAdmin || latest.currentMembership!=wallet.currentMembership || (latest.currentMembership==null && latest.memberUntil>0)){
        onRefreshWallet()
        error=context.getString(R.string.membership_checkout_refresh)
       }else billing.buyMembership(plan,accountId,latest)
      }
     },onManage={product->task{openPlaySubscriptions(context,product)}},
     modifier=Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp))
    SettingsPage.Credits->Column(
     Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp),
     verticalArrangement=Arrangement.spacedBy(12.dp)
    ){
     when{
      !online->Text(stringResource(R.string.account_offline),style=MaterialTheme.typography.bodyMedium)
      accountId==null->Button(onClick=onSignIn,enabled=enabled){Text(stringResource(R.string.sign_in))}
      else->{
       wallet?.let{
        Text(stringResource(R.string.credit_balance,it.balance),style=MaterialTheme.typography.titleLarge)
        for(pack in it.creditPacks){
         val price=prices[pack.id]?:continue
         OutlinedButton(enabled=enabled,onClick={task{billing.buy(pack,accountId)}}){
          Text(stringResource(R.string.buy_credits,pack.credits,price))
         }
        }
        if(pricesLoading)LinearProgressIndicator(Modifier.fillMaxWidth())
        else if(it.creditPacks.isNotEmpty()&&prices.isEmpty()){
         Text(stringResource(R.string.membership_prices_unavailable),style=MaterialTheme.typography.bodyMedium)
        }
       }
       TextButton(onClick=onRestore,enabled=enabled){Text(stringResource(R.string.restore))}
      }
     }
    }
    SettingsPage.Tabs->{
     val titles=listOf(R.string.family,R.string.preferences)
     PrimaryTabRow(selectedTabIndex=tab.coerceIn(titles.indices),containerColor=Paper){
      titles.forEachIndexed{index,title->Tab(selected=tab==index,onClick={tab=index;error=null},text={Text(stringResource(title))})}
     }
     if(tab==0){
      if(!online)Text(stringResource(R.string.account_offline),Modifier.padding(horizontal=24.dp,vertical=16.dp),style=MaterialTheme.typography.bodyMedium,color=Sea)
      else if(accountId==null)Button(onClick=onSignIn,enabled=enabled,modifier=Modifier.padding(horizontal=24.dp,vertical=8.dp)){
       Text(stringResource(R.string.sign_in))
      }
      FamilyPage(family,invite,enabled=enabled&&accountId!=null&&familyLoaded,
       onCreate={name,member->task{family=api.createFamily(name,member);invite=null;onRefreshAccess()}},
       onJoin={code,member->task{family=api.joinFamily(code,member);invite=null;onRefreshAccess()}},
       onInvite={task{invite=api.invite()}},
       onLeave={task{api.leaveFamily();family=null;invite=null;onRefreshAccess()}})
     }else{
      Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(24.dp),verticalArrangement=Arrangement.spacedBy(20.dp)){
       if(!BuildConfig.DEMO||online){
        if(wallet?.isAdmin!=true)OutlinedButton(onClick={error=null;page=SettingsPage.Credits}){Text(stringResource(R.string.credits_title))}
        if(!BuildConfig.DEMO){
         if(wallet?.isAdmin!=true||wallet.currentMembership!=null)OutlinedButton(onClick={error=null;page=SettingsPage.Membership}){Text(stringResource(R.string.membership_title))}
         if(online){
          if(wallet?.isAdmin==true)TextButton(onClick={task{uriHandler.openUri(BuildConfig.BACKEND_URL.trimEnd('/')+"/admin/sales/")}}){
           Text(stringResource(R.string.admin_book_sales))
          }
          TextButton(onClick={task{uriHandler.openUri(BuildConfig.BACKEND_URL.trimEnd('/')+"/privacy")}}){Text(stringResource(R.string.privacy_policy))}
          if(accountId!=null)TextButton(onClick={confirmDeletion=true},enabled=!busy&&!state.busy){
           Text(stringResource(R.string.delete_account),color=MaterialTheme.colorScheme.error)
          }
         }
        }
        HorizontalDivider()
       }
       Text(stringResource(R.string.ui_language),style=MaterialTheme.typography.titleMedium)
       LanguagePicker(state.settings.uiLanguage,"ui-language"){lang->
        if(lang!=state.settings.uiLanguage){model.settings(state.settings.copy(uiLanguage=lang));activity?.recreate()}
       }
       Text(stringResource(R.string.language_help),style=MaterialTheme.typography.bodyMedium,color=Sea)
       HorizontalDivider()
       Text(stringResource(R.string.reading_language),style=MaterialTheme.typography.titleMedium)
       LanguagePicker(state.settings.language,"reading-language"){model.settings(state.settings.copy(language=it))}
       Text(stringResource(R.string.explanation_language),style=MaterialTheme.typography.titleMedium)
       LanguagePicker(state.settings.explanation,"explanation-language"){model.settings(state.settings.copy(explanation=it))}
       SettingSwitch(stringResource(R.string.reduced_motion),state.settings.reducedMotion){model.settings(state.settings.copy(reducedMotion=it))}
      }
     }
    }
   }
  }
 }
}

@Composable private fun FamilyPage(family:FamilySummary?,invite:FamilyInvite?,enabled:Boolean,onCreate:(String,String)->Unit,onJoin:(String,String)->Unit,onInvite:()->Unit,onLeave:()->Unit){
 var name by rememberSaveable{mutableStateOf("")}
 var member by rememberSaveable{mutableStateOf("")}
 var code by rememberSaveable{mutableStateOf("")}
 var confirmLeave by remember{mutableStateOf(false)}
 var copied by remember(invite){mutableStateOf(false)}
 val clipboard=LocalClipboardManager.current
 Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),verticalArrangement=Arrangement.spacedBy(20.dp)){
  Text(family?.name?:stringResource(R.string.shared_family),style=MaterialTheme.typography.headlineSmall,fontFamily=FontFamily.Serif)
  Text(stringResource(R.string.family_help),style=MaterialTheme.typography.bodyLarge,color=Sea)
  if(family==null){
   OutlinedTextField(member,{member=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.your_name))},singleLine=true)
   OutlinedTextField(name,{name=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.family_name))},singleLine=true)
   Button(onClick={onCreate(name.trim(),member.trim())},enabled=enabled&&name.trim().length in 1..60&&member.trim().length in 1..80){Text(stringResource(R.string.create_family))}
   HorizontalDivider()
   OutlinedTextField(code,{code=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.invitation_code))},singleLine=true)
   OutlinedButton(onClick={onJoin(code.trim(),member.trim())},enabled=enabled&&code.trim().matches(Regex("[A-Za-z0-9_-]{24}"))&&member.trim().length in 1..80){Text(stringResource(R.string.join_family))}
  }else{
   Text(stringResource(R.string.family_members,family.members.size),style=MaterialTheme.typography.titleMedium)
   for(person in family.members)Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){Text(person.name,Modifier.weight(1f),style=MaterialTheme.typography.bodyLarge);Text(listOfNotNull(if(person.isYou)stringResource(R.string.you)else null,if(person.isOwner)stringResource(R.string.owner)else null).joinToString(" · "),color=Sea,style=MaterialTheme.typography.labelLarge)}
   if(family.isOwner){
    Button(onClick=onInvite,enabled=enabled&&family.members.size<6){Text(stringResource(R.string.invite_member))}
    invite?.let{
     SelectionContainerCompat(it.code)
     Text(stringResource(R.string.invite_help),style=MaterialTheme.typography.bodyMedium)
     OutlinedButton(onClick={clipboard.setText(AnnotatedString(it.code));copied=true}){Text(stringResource(if(copied)R.string.invite_copied else R.string.copy_invite))}
    }
   }
   HorizontalDivider()
   TextButton(onClick={confirmLeave=true},enabled=enabled){Text(stringResource(if(family.isOwner)R.string.delete_family else R.string.leave_family),color=MaterialTheme.colorScheme.error)}
  }
 }
 if(confirmLeave&&family!=null)AlertDialog(onDismissRequest={confirmLeave=false},title={Text(stringResource(if(family.isOwner)R.string.delete_family else R.string.leave_family))},text={Text(stringResource(if(family.isOwner)R.string.delete_help else R.string.leave_help))},confirmButton={TextButton(onClick={confirmLeave=false;onLeave()}){Text(stringResource(if(family.isOwner)R.string.delete_family else R.string.leave_family))}},dismissButton={TextButton(onClick={confirmLeave=false}){Text(stringResource(R.string.cancel))}})
}

@Composable private fun SelectionContainerCompat(code:String){androidx.compose.foundation.text.selection.SelectionContainer{Text(code,style=MaterialTheme.typography.titleMedium)}}
