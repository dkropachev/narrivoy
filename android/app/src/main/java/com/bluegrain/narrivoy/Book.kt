package com.bluegrain.narrivoy

import org.json.JSONObject
import org.json.JSONArray

fun JSONArray.objects()=(0 until length()).map{getJSONObject(it)}
data class Word(val id:String,val text:String,val start:Long,val end:Long,val meanings:Map<String,String>)
data class Passage(val id:String,val sceneId:String,val title:String,val text:String,val words:List<Word>)
data class Cue(val id:String,val sceneId:String,val layerId:String,val wordId:String,val action:String,val duration:Long,val repeat:Boolean)
data class Layer(val id:String,val asset:String,val x:Float,val y:Float,val width:Float)
data class Scene(val id:String,val title:String,val background:String,val layers:List<Layer>)
data class NarrationWord(val id:String,val start:Long,val end:Long)
data class Narration(val id:String,val title:String,val description:String,val audio:String,val duration:Long,val words:List<NarrationWord>)
data class NarratorVoice(val id:String,val title:String?,val description:String,val audio:String)
data class Edition(val language:String,val title:String,val audio:String,val duration:Long,val passages:List<Passage>,val cues:List<Cue>,val narrator:String?=null,val narrations:List<Narration> = emptyList(),
 val narratorId:String?=null,val narratorDescription:String=""){
 val words get()=passages.flatMap{it.words}
 val voices get()=listOf(NarratorVoice(narratorId?:"default",narrator,narratorDescription,audio))+
  narrations.map{NarratorVoice(it.id,it.title,it.description,it.audio)}
 fun hasVoice(id:String)=id==(narratorId?:"default")||narrations.any{it.id==id}
 fun narration(id:String):Edition {
  val selected=narrations.find{it.id==id}?:return this
  val timings=selected.words.associateBy{it.id}
  return copy(audio=selected.audio,duration=selected.duration,passages=passages.map{p->p.copy(words=p.words.map{w->val t=timings.getValue(w.id);w.copy(start=t.start,end=t.end)})})
 }
}
data class BookClassification(val audiences:Set<String> = emptySet(),val type:String?=null){
 companion object {
  fun parse(book:JSONObject):BookClassification {
   val classification=book.optJSONObject("classification")?:return BookClassification()
   val audiences=classification.optJSONArray("audiences")?.let{values->
    (0 until values.length()).mapNotNull{values.optString(it).takeIf(String::isNotBlank)}.toSet()
   }.orEmpty()
   val type=classification.optString("type").takeIf{!classification.isNull("type")&&it.isNotBlank()}
   return BookClassification(audiences,type)
  }
 }
}
data class Book(val id:String,val version:Int,val author:String,val cover:String,val scenes:List<Scene>,val editions:Map<String,Edition>,
 val classification:BookClassification=BookClassification(),val sourceLanguage:String="es"){
 companion object {
  private fun readMeanings(word:JSONObject,languages:List<String>,required:Boolean):Map<String,String>{
   val meanings=word.optJSONObject("meanings")
   if(meanings==null&&!required)return emptyMap()
   return languages.associateWith{checkNotNull(meanings).getString(it).also{value->require(value.isNotBlank())}}
  }
  fun parse(json:JSONObject):Book {
   val version=json.getInt("formatVersion")
   require(version in 1..2){"Unsupported book format"}
   val legacy=version==1
   val sourceLanguage=json.getString("sourceLanguage")
   val supportedLanguages=listOf("es","en","ru")
   val available=json.getJSONObject("editions")
   val languages=supportedLanguages.filter(available::has)
   require(sourceLanguage in languages&&(!legacy||(sourceLanguage=="es"&&languages==supportedLanguages)))
   val alignments=if(legacy)setOf("mfa")else setOf("mfa","whisper")
   val scenes=json.getJSONArray("scenes").objects().map{s->Scene(s.getString("id"),s.getString("title"),s.getString("background"),s.getJSONArray("layers").objects().map{Layer(it.getString("id"),it.getString("asset"),it.getDouble("x").toFloat(),it.getDouble("y").toFloat(),it.getDouble("width").toFloat())})}
   require(scenes.isNotEmpty()&&scenes.map{it.id}.distinct().size==scenes.size&&(!legacy||scenes.size==6))
   val editions=languages.associateWith{lang->
    val e=available.getJSONObject(lang)
    require(e.getString("language")==lang&&e.getString("alignment") in alignments&&e.getBoolean("transcriptVerified"))
    val passages=e.getJSONArray("passages").objects().map{p->Passage(p.getString("id"),p.getString("sceneId"),p.getString("title").also{require(it.isNotBlank())},p.getString("text"),p.getJSONArray("words").objects().map{w->Word(w.getString("id"),w.getString("text"),w.getLong("start"),w.getLong("end"),readMeanings(w,supportedLanguages,legacy))})}
    val cues=e.getJSONArray("cues").objects().map{c->Cue(c.getString("id"),c.getString("sceneId"),c.getString("layerId"),c.getString("wordId"),c.getString("action"),c.getLong("duration"),c.getBoolean("repeat"))}
    val narrations=e.optJSONArray("narrations")?.objects()?.map{n->
     require(n.getString("alignment") in alignments&&n.getBoolean("transcriptVerified"))
     Narration(n.getString("id").also{require(it!="default"&&it.matches(Regex("[a-z0-9][a-z0-9_-]{0,95}")))},n.getString("title").also{require(it.isNotBlank())},n.optString("description"),n.getString("audio"),n.getLong("duration"),n.getJSONArray("words").objects().map{w->NarrationWord(w.getString("id"),w.getLong("start"),w.getLong("end"))})
    }?:emptyList()
    val narratorId=if(e.has("narratorId"))e.getString("narratorId").also{
     require(it!="default"&&it.matches(Regex("[a-z0-9][a-z0-9_-]{0,95}")))
    }else null
    val edition=Edition(lang,e.getString("title"),e.getString("audio"),e.getLong("duration"),passages,cues,
     e.optString("narrator").takeIf{it.isNotBlank()},narrations,narratorId,e.optString("narratorDescription"))
    require(narratorId==null||edition.narrator!=null)
    require(edition.voices.map{it.id}.distinct().size==narrations.size+1)
    require((listOf(edition.audio)+narrations.map{it.audio}).distinct().size==narrations.size+1)
    for(n in narrations){
     require(n.duration>0&&n.words.map{it.id}==edition.words.map{it.id})
     var previous=0L
     n.words.forEach{w->require(w.start>=previous&&w.end>w.start&&w.end<=n.duration);previous=w.end}
    }
    require(edition.duration>0&&passages.map{it.id}.distinct().size==passages.size&&passages.map{it.sceneId}.toSet()==scenes.map{it.id}.toSet())
    require(edition.words.map{it.id}.distinct().size==edition.words.size)
    var previous=0L
    passages.forEach{p->require(p.words.isNotEmpty()&&p.text.trim().split(Regex("[\\s\\p{Z}\\uFEFF]+")).joinToString(" ")==p.words.joinToString(" "){it.text});p.words.forEach{w->require(w.start>=previous&&w.end>w.start&&w.end<=edition.duration);previous=w.end}}
    require(cues.map{it.id}.distinct().size==cues.size)
    cues.forEach{c->require(c.duration in 100..120000&&c.action in listOf("drift","flicker","open","sweep"));require(passages.any{p->p.sceneId==c.sceneId&&p.words.any{it.id==c.wordId}}&&scenes.single{it.id==c.sceneId}.layers.any{it.id==c.layerId})}
    json.getJSONArray("beats").objects().forEach{b->val cue=cues.single{it.id==b.getString("id")};require(cue.sceneId==b.getString("sceneId")&&cue.layerId==b.getString("layerId")&&cue.action==b.getString("action")&&cue.wordId==b.getJSONObject("words").getString(lang))}
    require(cues.size==json.getJSONArray("beats").length());edition
   }
   scenes.forEach{s->require(s.layers.map{it.id}.distinct().size==s.layers.size);s.layers.forEach{l->require(l.x in 0f..1f&&l.y in 0f..1f&&l.width>0&&l.width<=2)}}
   return Book(json.getString("id").also{require(it.matches(Regex("[a-z0-9][a-z0-9_-]{0,95}")))},json.getInt("version").also{require(it>0)},json.getString("author"),json.getString("cover"),scenes,editions,BookClassification.parse(json),sourceLanguage)
  }
 }
 fun assets():Set<String> = setOf(cover)+scenes.flatMap{listOf(it.background)+it.layers.map{l->l.asset}}+editions.values.flatMap{e->listOf(e.audio)+e.narrations.map{it.audio}}
}
data class VisualLayer(val layer:Layer,val action:String?,val active:Boolean,val progress:Float)
data class VisualState(val scene:Scene,val passage:Passage,val activeWord:String?,val layers:List<VisualLayer>)
fun sceneState(book:Book,edition:Edition,position:Long,reduced:Boolean,visiblePassage:String?=null):VisualState{
 val time=position.coerceIn(0,edition.duration)
 val p=edition.passages.find{it.id==visiblePassage}?:edition.passages.lastOrNull{it.words.first().start<=time}?:edition.passages.first()
 val clock=if(visiblePassage!=null)p.words.last().end else time
 val scene=book.scenes.single{it.id==p.sceneId}
 return VisualState(scene,p,if(visiblePassage==null)edition.words.find{time>=it.start&&time<it.end}?.id else null,scene.layers.map{l->
  val cue=edition.cues.find{it.sceneId==scene.id&&it.layerId==l.id};val start=edition.words.find{it.id==cue?.wordId}?.start?:0
  val active=cue==null||clock>=start;val elapsed=(clock-start).coerceAtLeast(0)
  val progress=if(!active)0f else if(cue==null||reduced)1f else if(cue.repeat)(elapsed%cue.duration).toFloat()/cue.duration else (elapsed.toFloat()/cue.duration).coerceAtMost(1f)
  VisualLayer(l,cue?.action,active,progress)
 })
}
