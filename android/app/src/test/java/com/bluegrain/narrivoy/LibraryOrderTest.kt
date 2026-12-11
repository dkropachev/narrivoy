package com.bluegrain.narrivoy

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class LibraryOrderTest {
 private fun book(id:String)=InstalledBook(Book(id,1,"","",emptyList(),emptyMap()),File(id))
 @Test fun readingBooksPrecedeUnreadAndFinishedBooks(){
  val unread=book("unread");val finished=book("finished");val reading=book("reading")
  val states=mapOf("unread" to LibraryProgress(false,0),"finished" to LibraryProgress(false,100),"reading" to LibraryProgress(true,1))
  assertEquals(listOf(reading,unread,finished),orderLibrary(listOf(unread,finished,reading)){states.getValue(it.book.id)})
 }
 @Test fun mostRecentlyReadBookComesFirst(){
  val older=book("older");val recent=book("recent")
  assertEquals(listOf(recent,older),orderLibrary(listOf(older,recent)){LibraryProgress(true,if(it==recent)20 else 10)})
 }
 @Test fun unreadBooksRetainTheirExistingOrder(){
  val books=listOf(book("z"),book("a"),book("m"))
  assertEquals(books,orderLibrary(books){LibraryProgress(false,0)})
 }
}
