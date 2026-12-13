package com.bluegrain.narrivoy

import android.os.Bundle
import android.content.Context
import android.content.res.Configuration
import java.util.Locale
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.res.stringResource
import android.graphics.BitmapFactory
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.compose.BackHandler
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.ClickableText
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.*
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextAlign
import com.android.billingclient.api.Purchase
import kotlinx.coroutines.*
import java.io.File
import kotlin.math.sin

val Paper=Color(0xfff6f2e9);val Ink=Color(0xff263c3d);val Sea=Color(0xff1a5360);val Lamp=Color(0xfff0d28b)
class MainActivity:ComponentActivity(){
 private lateinit var model:ReaderModel
 override fun attachBaseContext(base:Context){
  val language=base.getSharedPreferences("reader",0).getString("uiLanguage","en")!!
  val config=Configuration(base.resources.configuration).apply{setLocale(Locale.forLanguageTag(language))}
  super.attachBaseContext(base.createConfigurationContext(config))
 }
 override fun onCreate(savedInstanceState:Bundle?){super.onCreate(savedInstanceState);model=ViewModelProvider(this)[ReaderModel::class.java];setContent{MaterialTheme(colorScheme=lightColorScheme(primary=Sea,background=Paper,surface=Paper,onBackground=Ink,onSurface=Ink,secondary=Sea,secondaryContainer=Lamp)){Narrivoy(model)}}}
 override fun onStop(){model.background();super.onStop()}
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun Narrivoy(model:ReaderModel){
 val state by model.ui.collectAsStateWithLifecycle()
 val activity=checkNotNull(androidx.activity.compose.LocalActivity.current)
 val scope=rememberCoroutineScope()
 val api=remember{BooksApi(activity)}
 var accountId by remember{mutableStateOf<String?>(null)}
 var wallet by remember{mutableStateOf<WalletStatus?>(null)}
 var hubOpen by rememberSaveable{mutableStateOf(false)}
 var shopOpen by rememberSaveable{mutableStateOf(false)}
 var openCreditsFromShop by rememberSaveable{mutableStateOf(false)}
 val libraryScroll=rememberLazyListState()
 var hubFromLeft by rememberSaveable{mutableStateOf(true)}
 var narrationOpen by rememberSaveable{mutableStateOf(false)}
 var freeRemaining by remember{mutableIntStateOf(0)}
 var connectionEpoch by remember{mutableIntStateOf(0)}
 fun clearAccount(){
  api.clearSession()
  accountId=null
  wallet=null
  freeRemaining=0
  model.clearAccount()
 }
 var activeTasks by remember{mutableIntStateOf(0)}
 fun task(block:suspend()->Unit){
  scope.launch{
   activeTasks++
   model.busy(true)
   try{block()}catch(e:CancellationException){throw e}catch(e:Exception){
    model.message(e.message?:activity.getString(R.string.operation_failed))
   }finally{
    activeTasks--
    if(activeTasks==0)model.busy(false)
   }
  }
 }
 suspend fun refreshAccess(){
  val account=accountId ?: return
  val owned=api.ownership()
  if(account!=accountId)return
  model.ownership(owned)
  val remaining=api.request("/me").getInt("freeRemaining")
  if(account==accountId)freeRemaining=remaining
 }
 suspend fun refreshWallet(){
  val account=accountId
  val loaded=api.wallet()
  if(account!=accountId)return
  wallet=loaded
  model.membership(loaded)
 }
 suspend fun handlePurchases(purchases:List<Purchase>, announce:Boolean){
  val account=accountId ?: return
  if(api.token==null)return
  val offers=wallet ?: api.wallet()
  var pending=false
  for(purchase in purchases){
   if(account!=accountId)return
   if(purchase.accountIdentifiers?.obfuscatedAccountId?.let{it!=account}==true)continue
   if(purchase.purchaseState==Purchase.PurchaseState.PENDING){pending=true;continue}
   if(purchase.purchaseState!=Purchase.PurchaseState.PURCHASED)continue
   for(product in purchase.products)when(product){
    in offers.creditPackProductIds->api.verifyCredits(product,purchase.purchaseToken)
    in offers.membershipProductIds->api.verifyMembership(purchase.purchaseToken)
    else->api.restoreBook(product,purchase.purchaseToken)
   }
  }
  refreshWallet()
  refreshAccess()
  if(pending)model.message(activity.getString(R.string.payment_pending))
  else if(announce)model.message(activity.getString(R.string.purchases_checked))
 }
 val billing=remember{BillingGateway(activity,{purchases->task{handlePurchases(purchases,true)}},{model.message(it)})}
 DisposableEffect(billing){onDispose{billing.close()}}
 val lifecycle=LocalLifecycleOwner.current.lifecycle
 DisposableEffect(lifecycle){
  val observer=LifecycleEventObserver{_,event->if(event==Lifecycle.Event.ON_RESUME)connectionEpoch++}
  lifecycle.addObserver(observer)
  val connectivity=activity.getSystemService(android.net.ConnectivityManager::class.java)
  val callback=object:android.net.ConnectivityManager.NetworkCallback(){override fun onAvailable(network:android.net.Network){scope.launch{connectionEpoch++}}}
  connectivity.registerDefaultNetworkCallback(callback)
  onDispose{lifecycle.removeObserver(observer);connectivity.unregisterNetworkCallback(callback)}
 }
 LaunchedEffect(connectionEpoch){
  if(!BuildConfig.DEMO&&model.hasAccount()&&BuildConfig.BACKEND_URL.isNotBlank())try{
   val refreshed=if(accountId!=null)try{refreshWallet();true}catch(e:CancellationException){throw e}catch(_:Exception){false} else false
   if(!refreshed){
    val id=api.signIn(silent=true)
    if(accountId!=id){wallet=null;freeRemaining=0}
    accountId=id;model.account(id);refreshWallet()
   }
   refreshAccess()
   if(!localStudio)handlePurchases(billing.restore(),false)
  }catch(e:CancellationException){throw e}catch(e:BackendError){
   if(e.status==404)clearAccount()
  }catch(_:Exception){/* Keep the last verified offline ownership until reconnect succeeds. */}
 }
 LaunchedEffect(Unit){while(true){delay(5*60*1000L);if(!BuildConfig.DEMO&&api.token!=null)try{
  refreshWallet()
  refreshAccess()
 }catch(e:CancellationException){throw e}catch(e:BackendError){if(e.status==404)clearAccount()}catch(_:Exception){}}}
 fun signIn(){
  task{
   val id=api.signIn()
   if(accountId!=id){wallet=null;freeRemaining=0}
   accountId=id
   model.account(id)
   refreshWallet()
   refreshAccess()
   if(!localStudio)handlePurchases(billing.restore(),false)
  }
 }
 fun closeSettings(){
  hubOpen=false
  openCreditsFromShop=false
 }
 BackHandler(enabled=hubOpen||shopOpen||state.opened!=null){
  when{
   hubOpen->closeSettings()
   shopOpen->shopOpen=false
   state.lookup!=null->model.closeLookup()
   else->model.closeBook()
  }
 }
 val hubAction=stringResource(R.string.open_books_family)
 val narrationAction=stringResource(R.string.open_narration)
 val bottomInset=WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
 Box(Modifier.fillMaxSize().pointerInput(hubOpen,shopOpen,narrationOpen,bottomInset){
  val edgeWidth=80.dp.toPx()
  val pullDistance=32.dp.toPx()
  awaitEachGesture{
   val down=awaitFirstDown(requireUnconsumed=false,pass=PointerEventPass.Initial)
   if(hubOpen||shopOpen||narrationOpen)return@awaitEachGesture
   val fromBottom=down.position.y>size.height-bottomInset.toPx()-72.dp.toPx()
   val fromLeft=!fromBottom&&down.position.x<edgeWidth
   val fromRight=!fromBottom&&down.position.x>size.width-edgeWidth
   if(!fromLeft&&!fromRight&&!fromBottom)return@awaitEachGesture
   var direction=0 // 1: side navigation, 2: narration
   while(true){
    val event=awaitPointerEvent(PointerEventPass.Initial)
    val change=event.changes.firstOrNull{it.id==down.id}?:break
    if(!change.pressed)break
    val drag=change.position-down.position
    if(direction==0){
     val inward=if(fromLeft)drag.x else -drag.x
     if(fromBottom&&-drag.y>viewConfiguration.touchSlop&&-drag.y>kotlin.math.abs(drag.x))direction=2
     else if((fromLeft||fromRight)&&inward>viewConfiguration.touchSlop&&inward>kotlin.math.abs(drag.y))direction=1
     else if(kotlin.math.abs(drag.x)>viewConfiguration.touchSlop||kotlin.math.abs(drag.y)>viewConfiguration.touchSlop)break
    }
    if(direction!=0){
     change.consume()
     if(direction==2&&-drag.y>=pullDistance){narrationOpen=true;break}
     if(direction==1&&(if(fromLeft)drag.x else -drag.x)>=pullDistance){hubFromLeft=fromLeft;hubOpen=true;break}
    }
   }
  }
 }.semantics{
  if(!shopOpen&&!hubOpen){
   customActions=listOf(CustomAccessibilityAction(hubAction){hubOpen=true;true},CustomAccessibilityAction(narrationAction){narrationOpen=true;true})
  }
 }.testTag("settings-gesture")){
  if(shopOpen){
   BookshopScreen(
    state=state,
    api=api,
    accountId=accountId,
    wallet=wallet,
    freeRemaining=freeRemaining,
    ownedIds=model.ownedIds(),
    memberIds=model.memberIds(),
    onBack={shopOpen=false},
    onSignIn=::signIn,
    onRefreshAccount={task{refreshWallet();refreshAccess()}},
    onGetCredits={openCreditsFromShop=true;hubOpen=true},
    onDismissMessage={model.message(null)},
    onRead={book->shopOpen=false;model.open(book)},
    onDownload={book->task{api.download(book,model.store);model.reload()}},
    onClaim={book,download->task{
     api.claim(book.id)
     refreshAccess()
     if(download){api.download(book,model.store);model.reload()}
    }},
    onRedeem={book->task{
     api.redeem(book)
     refreshAccess()
     refreshWallet()
    }}
   )
  }else Scaffold(containerColor=Paper,bottomBar={
   if(state.opened==null)BookshopEntry { shopOpen=true }
  }){padding->
   Column(Modifier.fillMaxSize().padding(padding)){
    if(state.busy)LinearProgressIndicator(Modifier.fillMaxWidth())
    state.message?.let{message->ReaderMessage(message){model.message(null)}}
    val opened=state.opened
    if(opened!=null)Reader(model,state,opened)
    else LazyColumn(Modifier.fillMaxSize(),state=libraryScroll,contentPadding=PaddingValues(24.dp),verticalArrangement=Arrangement.spacedBy(20.dp)){
     item(key="narrivoy-brand"){NarrivoyBrand()}
     val books=state.installed.filter{it.book.editions.containsKey(state.settings.language)}
     items(books,key={it.book.id}){book->
      ElevatedCard(onClick={model.open(book)},colors=CardDefaults.elevatedCardColors(containerColor=Color(0xfffdfaf3)),elevation=CardDefaults.elevatedCardElevation(defaultElevation=1.dp)){
       val cover=remember(book.directory){BitmapFactory.decodeFile(File(book.directory,book.book.cover).path)?.asImageBitmap()}
       cover?.let{Image(it,book.book.editions.getValue(state.settings.language).title,Modifier.fillMaxWidth().aspectRatio(1.8f),contentScale=ContentScale.Crop)}
       Column(Modifier.padding(20.dp)){
        Text(book.book.editions.getValue(state.settings.language).title,fontFamily=FontFamily.Serif,style=MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(8.dp))
        Text(stringResource(R.string.book_offline,book.book.scenes.size),style=MaterialTheme.typography.bodyMedium,color=Sea)
       }
      }
     }
     if(books.isEmpty())item{Text(stringResource(R.string.empty_library),style=MaterialTheme.typography.bodyLarge)}
    }
   }
  }
  if(!shopOpen)SettingsSwipeHint(state.settings.reducedMotion,Modifier.align(Alignment.CenterEnd))
  AnimatedVisibility(visible=hubOpen,enter=slideInHorizontally(tween(if(state.settings.reducedMotion||shopOpen)0 else 240)){if(hubFromLeft)-it else it},exit=slideOutHorizontally(tween(if(state.settings.reducedMotion||shopOpen)0 else 200)){if(hubFromLeft)-it else it}){
   BooksFamilyScreen(
    model,api,billing,accountId,wallet,
    startAtCredits=openCreditsFromShop,
    onRefreshWallet={refreshWallet()},
    onRefreshAccess={refreshAccess()},
    onRestore={task{handlePurchases(billing.restore(),true)}},
    onSignIn=::signIn,
    onDeleteAccount={
     api.deleteAccount()
     clearAccount()
     closeSettings()
     model.message(activity.getString(R.string.account_deleted))
    },
    onClose=::closeSettings
   )
  }
 }
 val voiceBook=state.voiceSetupBook
 val voiceEdition=voiceBook?.book?.editions?.get(state.settings.language)
 if(voiceBook!=null&&voiceEdition!=null){
  NarratorSetup(voiceBook,voiceEdition,model){
   if(state.opened!=null)model.closeBook() else activity.finish()
  }
 }else if(narrationOpen)NarrationPanel(model,state){narrationOpen=false}
 state.lookup?.let{word->ModalBottomSheet(onDismissRequest=model::closeLookup,containerColor=Paper){
  Column(Modifier.padding(24.dp).padding(bottom=32.dp),verticalArrangement=Arrangement.spacedBy(16.dp)){
   Text(word.text,fontFamily=FontFamily.Serif,style=MaterialTheme.typography.headlineLarge)
   Text(stringResource(R.string.in_passage,languageName(state.settings.explanation)),style=MaterialTheme.typography.labelMedium,color=Sea)
   Text(word.meanings[state.settings.explanation]?:"",style=MaterialTheme.typography.bodyLarge)
   Button(onClick=model::closeLookup){Text(stringResource(R.string.back_story))}
  }
 }}
}

@Composable private fun SettingsSwipeHint(reducedMotion:Boolean,modifier:Modifier=Modifier){
 val pulse=remember{Animatable(0f)}
 LaunchedEffect(reducedMotion){
  if(reducedMotion)pulse.snapTo(.5f)
  else{
   pulse.snapTo(0f)
   delay(10000)
   while(isActive){
    pulse.animateTo(1f,tween(600))
    pulse.animateTo(0f,tween(600))
    delay(8800)
   }
  }
 }
 Canvas(modifier.padding(end=10.dp).size(width=14.dp,height=28.dp).graphicsLayer{
  alpha=pulse.value*.7f
  translationX=if(reducedMotion)0f else -8.dp.toPx()*pulse.value
 }){
  val tip=Offset(2.dp.toPx(),size.height/2)
  drawLine(Sea,Offset(size.width-2.dp.toPx(),3.dp.toPx()),tip,2.dp.toPx(),StrokeCap.Round)
  drawLine(Sea,tip,Offset(size.width-2.dp.toPx(),size.height-3.dp.toPx()),2.dp.toPx(),StrokeCap.Round)
 }
}

@Composable fun LanguagePicker(current:String,tag:String="language",onSelect:(String)->Unit){Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){for(lang in listOf("es","en","ru"))FilterChip(selected=current==lang,onClick={onSelect(lang)},label={Text(languageName(lang))},modifier=Modifier.testTag("$tag-$lang"))}}
@Composable fun SettingSwitch(label:String,value:Boolean,onChange:(Boolean)->Unit){Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){Text(label,Modifier.weight(1f),fontSize=15.sp);Switch(value,onChange)}}
fun languageName(lang:String)=when(lang){"es"->"Español";"ru"->"Русский";else->"English"}
fun duration(ms:Long)="%d:%02d".format(ms/60000,(ms/1000)%60)

@OptIn(ExperimentalFoundationApi::class)
@Composable fun Reader(model:ReaderModel,state:ReaderUi,opened:InstalledBook){
 val e=state.edition?:return;val silent=!state.settings.narration
 val visible=if(silent)state.visiblePassage?:e.passages.first().id else null
 val visual=sceneState(opened.book,e,state.position,state.settings.reducedMotion,visible)
 val list=rememberLazyListState()
 LaunchedEffect(e.language,state.narrationId,silent){if(silent){val restored=e.passages.indexOfFirst{it.id==state.visiblePassage}.coerceAtLeast(0);list.scrollToItem(restored);snapshotFlow{val info=list.layoutInfo;val center=(info.viewportStartOffset+info.viewportEndOffset)/2;info.visibleItemsInfo.find{it.offset<=center&&it.offset+it.size>center}?.index?:list.firstVisibleItemIndex}.collect{index->e.passages.getOrNull(index)?.let{model.visible(it.id)}}}}
 Column(Modifier.fillMaxSize()){
  SceneCanvas(opened,visual,state.settings.reducedMotion,Modifier.fillMaxWidth().height(208.dp))
  Row(Modifier.fillMaxWidth().padding(horizontal=24.dp,vertical=10.dp),horizontalArrangement=Arrangement.SpaceBetween){Text("${e.passages.indexOf(visual.passage)+1} / ${e.passages.size}  ·  ${visual.passage.title}",fontSize=11.sp,color=Sea,modifier=Modifier.weight(1f));if(silent||visual.passage.words.any{it.meanings.isNotEmpty()})Text(stringResource(if(silent)R.string.read_pace else R.string.explore_word),fontSize=9.sp,letterSpacing=.8.sp,color=Sea)}
  LazyColumn(state=list,modifier=Modifier.weight(1f).fillMaxWidth().testTag("passages"),contentPadding=PaddingValues(horizontal=24.dp,vertical=12.dp),verticalArrangement=Arrangement.spacedBy(28.dp)){
   items(e.passages,key={it.id}){p->
    val requester=remember{BringIntoViewRequester()};var layout by remember{mutableStateOf<TextLayoutResult?>(null)}
    val offsets=remember(p){buildMap{var at=0;for(w in p.words){put(w.id,at);at+=w.text.length+1}}}
    val annotated=buildAnnotatedString{for(w in p.words){pushStringAnnotation("word",w.id);withStyle(SpanStyle(background=if(visual.activeWord==w.id)Lamp else Color.Transparent)){append(w.text)};pop();append(" ")}}
    LaunchedEffect(visual.activeWord,layout,state.settings.autoScroll){if(state.settings.autoScroll&&!silent){val offset=offsets[visual.activeWord];if(offset!=null)layout?.let{requester.bringIntoView(it.getBoundingBox(offset))}}}
    ClickableText(annotated,modifier=Modifier.fillMaxWidth().bringIntoViewRequester(requester).semantics{contentDescription=p.text},style=TextStyle(color=Ink,fontFamily=FontFamily.Serif,fontSize=22.sp,lineHeight=34.sp),onTextLayout={layout=it},onClick={offset->annotated.getStringAnnotations("word",offset,offset).firstOrNull()?.let{tag->p.words.find{it.id==tag.item&&it.meanings.isNotEmpty()}?.let(model::lookup)}})
   }
  }

  NarrationTransport(model,state)
 }
}

@Composable fun SceneCanvas(opened:InstalledBook,state:VisualState,reduced:Boolean,modifier:Modifier=Modifier){
 val images=remember(opened.directory,state.scene.id){(listOf(state.scene.background)+state.scene.layers.map{it.asset}).associateWith{path->BitmapFactory.decodeFile(File(opened.directory,path).path)?.asImageBitmap()}}
 val sceneLabel=stringResource(R.string.illustrated_scene,state.passage.title)
 Canvas(modifier.semantics{contentDescription=sceneLabel}){
  images[state.scene.background]?.let{drawImage(it,dstSize=IntSize(size.width.toInt(),size.height.toInt()))}
  for(v in state.layers){val bitmap=images[v.layer.asset]?:continue;if(!v.active&&v.action!="open")continue;val l=v.layer
   val width=l.width*size.width;val height=width*bitmap.height/bitmap.width;val x=l.x*size.width;val y=l.y*size.height
   val p=v.progress;val alpha=if(v.action=="flicker"&&!reduced).78f+sin(p*Math.PI*2).toFloat()*.22f else 1f
   withTransform({
    if(v.action=="sweep"){translate(x,y);rotate(if(reduced)170f else 150f+p*65f,Offset.Zero);translate(0f,-height/2)}
    else {translate(x-width/2+(if(v.action=="drift"&&!reduced)p*size.width*.35f else 0f),y-height/2);if(v.action=="open")scale(1f-p*.94f,1f,Offset.Zero)}
   }){drawImage(bitmap,dstSize=IntSize(width.toInt().coerceAtLeast(1),height.toInt().coerceAtLeast(1)),alpha=alpha)}
  }
 }
}
