package com.bluegrain.narrivoy

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.android.billingclient.api.*
import com.android.billingclient.api.BillingFlowParams.ProductDetailsParams.SubscriptionProductReplacementParams
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.time.Instant
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class BookExcerpt(val title:String,val text:String){
 companion object {
  fun opening(edition:Edition)=edition.passages.first().let { passage->
   val text=passage.text.trim()
   val length=text.codePointCount(0,text.length)
   val sample=if(length<=600)text else {
    val prefix=text.substring(0,text.offsetByCodePoints(0,600))
    prefix.substringBeforeLast(' ',prefix).trimEnd()+"…"
   }
   BookExcerpt(passage.title,sample)
  }
 }
}
data class CatalogBook(
 val id:String,val title:String,val author:String,val productId:String,val sha256:String,val size:Long,val version:Int,
 val creditPrice:Int=1,val membershipIncluded:Boolean=false,val hasCover:Boolean=false,val excerpt:BookExcerpt?=null,
 val classification:BookClassification=BookClassification()
)
data class ShopProduct(val id:String,val credits:Int,val basePlanId:String?=null)
data class CurrentMembership(val productId:String,val credits:Int,val status:String,val nextCredits:Int?=null)
data class WalletStatus(
 val balance:Long,val memberUntil:Long,val memberBookIds:Set<String>,
 val creditPacks:List<ShopProduct>,val memberships:List<ShopProduct>,
 val creditPackProductIds:Set<String>,val membershipProductIds:Set<String>,val currentMembership:CurrentMembership?,
 val isAdmin:Boolean=false
)
data class FamilyMember(val id:String,val name:String,val isYou:Boolean,val isOwner:Boolean)
data class FamilySummary(val id:String,val name:String,val isOwner:Boolean,val members:List<FamilyMember>)
data class FamilyInvite(val code:String,val expiresAt:String)
class BackendError(val status:Int,message:String):Exception(message)

internal val localStudio = BuildConfig.DEBUG && BuildConfig.APPLICATION_ID.endsWith(".local")
internal val canAuthenticate = BuildConfig.GOOGLE_WEB_CLIENT_ID.isNotBlank()

class BooksApi(private val activity:Activity){
 private val client=OkHttpClient.Builder().connectTimeout(20,TimeUnit.SECONDS).readTimeout(60,TimeUnit.SECONDS).build()
 private val coverClient=client.newBuilder().cache(Cache(File(activity.cacheDir,"catalog-covers"),24L*1024*1024)).build()
 var token:String?=null;private set
 private var session=0
 suspend fun signIn(silent:Boolean=false):String{
  val previousSession=session
  val credential=googleCredential(silent)
  val profile=send("/me",if(silent)null else JSONObject(),credential,"GET")
  if(previousSession!=session)throw CancellationException("Account session changed")
  session++
  token=credential
  return profile.getString("accountId")
 }
 private suspend fun googleCredential(silent:Boolean):String{
  require(BuildConfig.GOOGLE_WEB_CLIENT_ID.isNotBlank()){"Google sign-in needs a configured client ID"}
  val option=if(silent){
   GetGoogleIdOption.Builder().setServerClientId(BuildConfig.GOOGLE_WEB_CLIENT_ID)
    .setFilterByAuthorizedAccounts(true).setAutoSelectEnabled(true).build()
  }else GetSignInWithGoogleOption.Builder(BuildConfig.GOOGLE_WEB_CLIENT_ID).build()
  val request=GetCredentialRequest.Builder().addCredentialOption(option).setPreferImmediatelyAvailableCredentials(silent).build()
  val result=try{
   CredentialManager.create(activity).getCredential(activity,request)
  }catch(error:NoCredentialException){
   if(silent)throw error
   throw IllegalStateException(activity.getString(R.string.google_account_unavailable),error)
  }
  return GoogleIdTokenCredential.createFrom(result.credential.data).idToken
 }
 private fun url(path:String):String {
  val backend=BuildConfig.BACKEND_URL
  require(backend.startsWith("https://")||localStudio&&backend.startsWith("http://127.0.0.1:")){"Connect this build to an HTTPS book backend"}
  return backend.trimEnd('/')+path
 }
 suspend fun request(path:String,body:JSONObject?=null):JSONObject{
  val credential=token
  val result=send(path,body,credential,"GET")
  if(credential!=null&&credential!=token)throw CancellationException("Account session changed")
  return result
 }
 private suspend fun send(path:String,body:JSONObject?,credential:String?,method:String):JSONObject=withContext(Dispatchers.IO){
  val r=Request.Builder().url(url(path))
  credential?.let{r.header("Authorization","Bearer $it")}
  if(body!=null)r.post(body.toString().toRequestBody("application/json".toMediaType()))
  else r.method(method,null)
  client.newCall(r.build()).execute().use{response->
   val result=response.body?.string().orEmpty()
   if(!response.isSuccessful){
    val message=runCatching{JSONObject(result).getString("error")}.getOrDefault("Backend unavailable")
    throw BackendError(response.code,message)
   }
   if(result.isBlank())JSONObject() else JSONObject(result)
  }
 }
 suspend fun deleteAccount(){send("/me",null,checkNotNull(token),"DELETE")}
 fun clearSession(){session++;token=null}
 suspend fun catalog(lang:String):List<CatalogBook>{
  val json=request("/catalog?language=$lang")
  return json.getJSONArray("books").objects().map{
   val excerpt=it.optJSONObject("excerpt")?.let { sample->BookExcerpt(sample.getString("title"),sample.getString("text")) }
   CatalogBook(it.getString("id"),it.getString("title"),it.getString("author"),it.getString("productId"),
    it.getString("sha256"),it.getLong("size"),it.getInt("version"),it.optInt("creditPrice",1),
    it.optBoolean("membershipIncluded"),it.optBoolean("hasCover"),excerpt,BookClassification.parse(it))
  }
 }
 suspend fun cover(book:CatalogBook):Bitmap?=withContext(Dispatchers.IO){
  if(!book.hasCover||!book.id.matches(Regex("[a-z0-9][a-z0-9-]{0,95}"))||!book.sha256.matches(Regex("[a-f0-9]{64}")))return@withContext null
  val request=Request.Builder().url(url("/books/${book.id}/cover?sha256=${book.sha256}")).build()
  coverClient.newCall(request).execute().use{response->
   val body=response.body ?: return@use null
   if(!response.isSuccessful||body.contentType()?.type!="image")return@use null
   val source=body.source()
   if(source.request(8L*1024*1024+1))return@use null
   val bytes=source.readByteArray()
   val options=BitmapFactory.Options().apply{inJustDecodeBounds=true}
   BitmapFactory.decodeByteArray(bytes,0,bytes.size,options)
   val dimension=maxOf(options.outWidth,options.outHeight)
   if(dimension !in 1..16384)return@use null
   options.inSampleSize=1
   while(dimension/options.inSampleSize>1600)options.inSampleSize*=2
   options.inJustDecodeBounds=false
   BitmapFactory.decodeByteArray(bytes,0,bytes.size,options)
  }
 }
 suspend fun wallet():WalletStatus {
  val json=request("/me/wallet")
  fun strings(key:String)=json.optJSONArray(key)?.let{values->(0 until values.length()).map{values.getString(it)}.toSet()}
  fun product(item:JSONObject)=ShopProduct(item.getString("productId"),item.getInt("credits"),item.optString("basePlanId").ifBlank{null})
  val packs=json.optJSONArray("creditPacks")?.objects()?.map(::product) ?: listOf(product(json.getJSONObject("creditPack")))
  val memberships=json.optJSONArray("memberships")?.objects()?.map(::product) ?: listOf(product(json.getJSONObject("membership")))
  val until=if(json.isNull("memberUntil"))0L else Instant.parse(json.getString("memberUntil")).toEpochMilli()
  val current=json.optJSONObject("currentMembership")?.let {
   CurrentMembership(it.getString("productId"),it.getInt("credits"),it.getString("status"),it.optInt("nextCredits").takeIf{credits->credits>0})
  }
  return WalletStatus(json.getLong("balance"),until,strings("memberBookIds").orEmpty(),packs,memberships,
   strings("creditPackProductIds") ?: packs.map{it.id}.toSet(),
   strings("membershipProductIds") ?: memberships.map{it.id}.toSet(),current,json.optBoolean("isAdmin"))
 }
 suspend fun redeem(book:CatalogBook){request("/books/${book.id}/redeem",JSONObject().put("creditPrice",book.creditPrice))}
 suspend fun verifyCredits(productId:String,token:String){request("/me/wallet/credit-packs",JSONObject().put("productId",productId).put("token",token))}
 suspend fun verifyMembership(token:String){request("/me/wallet/membership",JSONObject().put("token",token))}
 suspend fun ownership():Set<String>{val a=request("/me/ownership").getJSONArray("bookIds");return (0 until a.length()).map{a.getString(it)}.toSet()}
 private fun parseFamily(json:JSONObject):FamilySummary?{
  val f=json.optJSONObject("family")?:return null
  return FamilySummary(f.getString("id"),f.getString("name"),f.getBoolean("isOwner"),f.getJSONArray("members").objects().map{FamilyMember(it.getString("id"),it.getString("name"),it.getBoolean("isYou"),it.getBoolean("isOwner"))})
 }
 suspend fun family():FamilySummary?=parseFamily(request("/me/family"))
 suspend fun createFamily(name:String,displayName:String):FamilySummary?=parseFamily(request("/me/family",JSONObject().put("name",name).put("displayName",displayName)))
 suspend fun joinFamily(code:String,displayName:String):FamilySummary?=parseFamily(request("/me/family/join",JSONObject().put("code",code.trim()).put("displayName",displayName)))
 suspend fun invite():FamilyInvite{val i=request("/me/family/invitations",JSONObject());return FamilyInvite(i.getString("code"),i.getString("expiresAt"))}
 suspend fun leaveFamily(){request("/me/family/leave",JSONObject())}
 suspend fun claim(id:String){request("/books/$id/claim",JSONObject())}
 suspend fun restoreBook(productId:String,purchaseToken:String){request("/me/book-purchases/restore",JSONObject().put("token",purchaseToken).put("productId",productId))}
 suspend fun download(book:CatalogBook,store:BookStore):InstalledBook=withContext(Dispatchers.IO){
  require(book.id.matches(Regex("[a-z0-9-]+"))&&book.sha256.matches(Regex("[a-f0-9]{64}"))&&book.size in 1..200L*1024*1024)
  val partial=File(activity.filesDir,"${book.id}-${book.sha256}.partial");if(partial.length()>book.size)partial.delete()
  if(partial.length()<book.size){
   val start=partial.length();val request=Request.Builder().url(url("/books/${book.id}/package")).header("Authorization","Bearer ${token?:error("Sign in before downloading")}").header("Accept-Encoding","identity")
   if(start>0)request.header("Range","bytes=$start-").header("If-Range","\"${book.sha256}\"")
   client.newCall(request.build()).execute().use{r->
    check(r.code==200||r.code==206){"Download interrupted (${r.code}); sign in or retry"}
    val append=r.code==206&&start>0
    if(r.code==206)require(r.header("Content-Range")=="bytes $start-${book.size-1}/${book.size}")
    r.body!!.byteStream().use{input->java.io.FileOutputStream(partial,append).use{out->val bytes=ByteArray(65536);var total=if(append)start else 0L;while(true){val n=input.read(bytes);if(n<0)break;total+=n;require(total<=book.size);out.write(bytes,0,n)}}}
   }
  }
  check(partial.length()==book.size){"Download interrupted; tap Download to resume"}
  if(sha256(partial)!=book.sha256){partial.delete();error("Download checksum mismatch; please retry")}
  store.install(partial,book.sha256).also{partial.delete()}
 }
}
class BillingGateway(private val activity:Activity,private val onPurchases:(List<Purchase>)->Unit,private val onError:(String)->Unit){
 private val client=BillingClient.newBuilder(activity).enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build()).enableAutoServiceReconnection().setListener{result,purchases->if(result.responseCode==BillingClient.BillingResponseCode.OK)onPurchases(purchases?:emptyList()) else if(result.responseCode!=BillingClient.BillingResponseCode.USER_CANCELED)onError("Google Play: ${result.debugMessage}")}.build()
 private val connection=Mutex()
 private suspend fun connected()=connection.withLock{if(client.isReady)return@withLock;suspendCancellableCoroutine<Unit>{c->client.startConnection(object:BillingClientStateListener{override fun onBillingServiceDisconnected(){};override fun onBillingSetupFinished(result:BillingResult){if(!c.isActive)return;if(result.responseCode==BillingClient.BillingResponseCode.OK)c.resume(Unit)else c.resumeWithException(IllegalStateException("Google Play unavailable: ${result.debugMessage}"))}})}}
 private data class PlayOffer(val details:ProductDetails,val token:String?,val price:String)
 private suspend fun offer(product:ShopProduct):PlayOffer? {
  connected()
  val type=if(product.basePlanId==null) BillingClient.ProductType.INAPP else BillingClient.ProductType.SUBS
  val request=QueryProductDetailsParams.Product.newBuilder().setProductId(product.id).setProductType(type).build()
  val details=suspendCancellableCoroutine<ProductDetails?>{c->
   client.queryProductDetailsAsync(QueryProductDetailsParams.newBuilder().setProductList(listOf(request)).build()){result,products->
    if(!c.isActive)return@queryProductDetailsAsync
    if(result.responseCode==BillingClient.BillingResponseCode.OK)c.resume(products.productDetailsList.firstOrNull())
    else c.resumeWithException(IllegalStateException("Google Play unavailable: ${result.debugMessage}"))
   }
  } ?: return null
  if(product.basePlanId==null) {
   val buy=details.oneTimePurchaseOfferDetails ?: return null
   return PlayOffer(details,buy.offerToken,buy.formattedPrice)
  }
  val plan=details.subscriptionOfferDetails?.firstOrNull{it.basePlanId==product.basePlanId && it.offerId==null} ?: return null
  val price=plan.pricingPhases.pricingPhaseList.singleOrNull()?.formattedPrice ?: return null
  return PlayOffer(details,plan.offerToken,price)
 }
 suspend fun price(product:ShopProduct):String?=offer(product)?.price
 suspend fun buyMembership(product:ShopProduct,accountId:String,wallet:WalletStatus){
  val subscriptions=purchases(BillingClient.ProductType.SUBS).filter { purchase->
   purchase.products.any{it in wallet.membershipProductIds} &&
    purchase.accountIdentifiers?.obfuscatedAccountId?.let{it==accountId}!=false
  }
  val current=wallet.currentMembership
  val replacement=if(current==null){
   check(subscriptions.isEmpty()){activity.getString(R.string.membership_checkout_refresh)}
   null
  }else{
   check(current.status=="active" && current.nextCredits==null && current.productId!=product.id)
   checkNotNull(subscriptions.singleOrNull{
    current.productId in it.products && it.purchaseState==Purchase.PurchaseState.PURCHASED &&
     it.isAcknowledged && it.isAutoRenewing && it.pendingPurchaseUpdate==null
   }){activity.getString(R.string.membership_checkout_refresh)}
  }
  launchPurchase(product,accountId,current?.productId,replacement?.purchaseToken)
 }
 suspend fun buy(product:ShopProduct,accountId:String)=launchPurchase(product,accountId)
 private suspend fun launchPurchase(product:ShopProduct,accountId:String,oldProductId:String?=null,oldToken:String?=null){
  val offer=checkNotNull(offer(product)){"This product is not available in Google Play"}
  val item=BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(offer.details)
  offer.token?.let{item.setOfferToken(it)}
  val flow=BillingFlowParams.newBuilder().setObfuscatedAccountId(accountId)
  if(oldProductId!=null && oldToken!=null){
   item.setSubscriptionProductReplacementParams(SubscriptionProductReplacementParams.newBuilder()
    .setOldProductId(oldProductId)
    .setReplacementMode(SubscriptionProductReplacementParams.ReplacementMode.DEFERRED)
    .build())
   flow.setSubscriptionUpdateParams(BillingFlowParams.SubscriptionUpdateParams.newBuilder().setOldPurchaseToken(oldToken).build())
  }
  val result=client.launchBillingFlow(activity,flow.setProductDetailsParamsList(listOf(item.build())).build())
  check(result.responseCode==BillingClient.BillingResponseCode.OK){result.debugMessage}
 }
 suspend fun restore():List<Purchase> = purchases(BillingClient.ProductType.INAPP)+purchases(BillingClient.ProductType.SUBS)
 private suspend fun purchases(type:String):List<Purchase>{
  connected()
  return suspendCancellableCoroutine{c->
   client.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(type).build()){r,rows->
    if(!c.isActive)return@queryPurchasesAsync
    if(r.responseCode==BillingClient.BillingResponseCode.OK)c.resume(rows)
    else c.resumeWithException(IllegalStateException("Purchase restoration failed: ${r.debugMessage}"))
   }
  }
 }
 fun close(){client.endConnection()}
}
