import java.net.URI
import java.security.MessageDigest

plugins { id("com.android.application"); id("org.jetbrains.kotlin.android"); id("org.jetbrains.kotlin.plugin.compose") }
fun setting(name:String)=providers.gradleProperty(name).orElse(providers.environmentVariable(name)).getOrElse("")
val localBuild=setting("NARRIVOY_LOCAL_BUILD")=="true"
val bundledBook=rootProject.file(setting("NARRIVOY_DEMO_BOOKPACK").ifBlank { "../artifacts/narrivoy-fixture-v1.bookpack" })
fun quoted(s:String)="\""+s.replace("\\","\\\\").replace("\"","\\\"")+"\""
val uploadSigning = listOf("ANDROID_UPLOAD_KEYSTORE", "ANDROID_UPLOAD_STORE_PASSWORD",
 "ANDROID_UPLOAD_KEY_ALIAS", "ANDROID_UPLOAD_KEY_PASSWORD")
 .associateWith { providers.environmentVariable(it).orNull.orEmpty() }
val signingRequested = uploadSigning.values.any { it.isNotEmpty() }
if (signingRequested) {
 val missing = uploadSigning.filterValues { it.isEmpty() }.keys
 require(missing.isEmpty()) { "Missing Android upload signing settings: ${missing.joinToString()}" }
}
android {
 namespace="com.bluegrain.narrivoy";compileSdk=36
 defaultConfig {
  applicationId="com.bluegrain.narrivoy";minSdk=26;targetSdk=36;versionCode=2;versionName="0.2.0"
  testInstrumentationRunner="androidx.test.runner.AndroidJUnitRunner"
  buildConfigField("String","BACKEND_URL",quoted(setting("BACKEND_URL")))
  buildConfigField("String","GOOGLE_WEB_CLIENT_ID",quoted(setting("GOOGLE_WEB_CLIENT_ID")))
  buildConfigField("String","BUNDLED_BOOK_HASH",quoted(""))
 }
 flavorDimensions+="delivery"
 val uploadConfig = if (signingRequested) signingConfigs.create("playUpload") {
  storeFile = file(uploadSigning.getValue("ANDROID_UPLOAD_KEYSTORE"))
  storePassword = uploadSigning.getValue("ANDROID_UPLOAD_STORE_PASSWORD")
  keyAlias = uploadSigning.getValue("ANDROID_UPLOAD_KEY_ALIAS")
  keyPassword = uploadSigning.getValue("ANDROID_UPLOAD_KEY_PASSWORD")
 } else null
 productFlavors {
  create("demo") {
   dimension="delivery";applicationIdSuffix=".demo";buildConfigField("boolean","DEMO","true")
   val pack=bundledBook
   val digest=MessageDigest.getInstance("SHA-256")
   if(pack.exists())pack.inputStream().use{input->val buffer=ByteArray(65536);while(true){val count=input.read(buffer);if(count<0)break;digest.update(buffer,0,count)}}
   buildConfigField("String","BUNDLED_BOOK_HASH",quoted(if(pack.exists())digest.digest().joinToString(""){"%02x".format(it)} else ""))
  }
  create("production") {
   dimension="delivery"
   buildConfigField("boolean","DEMO","false")
   if (uploadConfig != null) signingConfig = uploadConfig
  }
 }
 buildTypes {
  debug {
   if(localBuild){
    applicationIdSuffix=".local"
    resValue("string","app_name","Narrivoy Local")
   }
  }
  release{isMinifyEnabled=false}
 }
 bundle { language { enableSplit=false } }
 buildFeatures {compose=true;buildConfig=true}
 compileOptions {sourceCompatibility=JavaVersion.VERSION_17;targetCompatibility=JavaVersion.VERSION_17}
 kotlinOptions{jvmTarget="17"}
 sourceSets.getByName("demo").assets.srcDir(layout.buildDirectory.dir("generated/demoAssets"))
 testOptions {unitTests.isReturnDefaultValues=true}
}
val prepareDemoAssets by tasks.registering(Sync::class){
 val pack=bundledBook
 from(pack);into(layout.buildDirectory.dir("generated/demoAssets/bookpacks"))
 doFirst {require(pack.exists()){"Run npm run book:fixture or set NARRIVOY_DEMO_BOOKPACK to a validated bookpack"}}
}
tasks.configureEach {
 if(name=="preDemoDebugBuild"||name=="preDemoReleaseBuild")dependsOn(prepareDemoAssets)
 if(name=="preProductionReleaseBuild")doFirst{
  val backend = URI(setting("BACKEND_URL"))
  require(backend.scheme=="https" && backend.host!=null && backend.userInfo==null &&
   backend.rawPath in listOf("", "/") && backend.query==null && backend.fragment==null) {
   "Set BACKEND_URL to the HTTPS origin of the production API"
  }
  require(Regex("[A-Za-z0-9_-]+\\.apps\\.googleusercontent\\.com").matches(setting("GOOGLE_WEB_CLIENT_ID"))) {
   "Set GOOGLE_WEB_CLIENT_ID to the Google OAuth web client ID"
  }
 }
}
dependencies {
 implementation(platform("androidx.compose:compose-bom:2025.11.00"))
 implementation("androidx.activity:activity-compose:1.11.0")
 implementation("androidx.compose.material3:material3")
 implementation("androidx.compose.ui:ui-tooling-preview")
 debugImplementation("androidx.compose.ui:ui-tooling")
 implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.4")
 implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
 implementation("androidx.media3:media3-exoplayer:1.8.0")
 implementation("androidx.media3:media3-session:1.8.0")
 implementation("androidx.credentials:credentials:1.5.0")
 implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
 implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
 implementation("com.android.billingclient:billing-ktx:8.1.0")
 implementation("com.squareup.okhttp3:okhttp:4.12.0")
 testImplementation("junit:junit:4.13.2")
 testImplementation("org.json:json:20250517")
 androidTestImplementation("androidx.test.ext:junit:1.3.0")
 androidTestImplementation("androidx.test:runner:1.7.0")
 androidTestImplementation(platform("androidx.compose:compose-bom:2025.11.00"))
 androidTestImplementation("androidx.compose.ui:ui-test-junit4")
 debugImplementation("androidx.compose.ui:ui-test-manifest")
}
