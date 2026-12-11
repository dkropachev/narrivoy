package com.bluegrain.narrivoy

import org.junit.Assert.assertEquals
import org.junit.Test

class NarrationProgressTest {
 private fun edition(starts:List<Long>,duration:Long)=Edition("en","Story","audio.wav",duration,listOf(Passage("p","s","Title","one two three",starts.mapIndexed{i,start->Word("w$i",listOf("one","two","three")[i],start,start+100,emptyMap())})),emptyList())
 private val before=edition(listOf(0,1000,2000),3000)
 private val after=edition(listOf(0,2000,3000),5000)
 @Test fun bookmarksFollowTheSameWordInTheNewRecording(){assertEquals(2000L,remapNarrationPosition(before,after,1000));assertEquals(3000L,remapNarrationPosition(before,after,2000))}
 @Test fun preservesPositionBetweenWordAnchors(){assertEquals(2500L,remapNarrationPosition(before,after,1500));assertEquals(4000L,remapNarrationPosition(before,after,2500))}
 @Test fun unreadAndFinishedBooksRemainUnreadAndFinished(){assertEquals(0L,remapNarrationPosition(before,after,0));assertEquals(5000L,remapNarrationPosition(before,after,3000))}
}
