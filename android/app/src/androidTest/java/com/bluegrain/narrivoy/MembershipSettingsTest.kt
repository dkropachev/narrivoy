package com.bluegrain.narrivoy

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MembershipSettingsTest {
 @get:Rule val compose=createAndroidComposeRule<ComponentActivity>()
 private val small=ShopProduct("narrivoy_membership_2",2,"monthly")
 private val large=ShopProduct("narrivoy_membership_8",8,"monthly")
 private val plans=listOf(small,large)
 private val prices=mapOf(small.id to "\$1.00",large.id to "\$4.00")
 private val current=CurrentMembership(small.id,small.credits,"active")
 private val paidUntil=System.currentTimeMillis()+86_400_000
 private fun wallet(membership:CurrentMembership?)=WalletStatus(
  2,if(membership==null)0 else paidUntil,emptySet(),emptyList(),plans,emptySet(),prices.keys,membership
 )
 private fun text(id:Int,vararg args:Any)=compose.onNodeWithText(compose.activity.getString(id,*args))

 @Test fun paidReaderCanChooseOtherPlanAndOpenCancellation(){
  var selected:ShopProduct?=null
  var managed:String?=null
  compose.setContent {
   MaterialTheme(colorScheme=lightColorScheme(primary=Sea,background=Paper,surface=Paper,onSurface=Ink)){
    Surface{
     MembershipSettings(wallet(current),prices,true,true,{}, {selected=it}, {managed=it},
      Modifier.verticalScroll(rememberScrollState()).padding(24.dp))
    }
   }
  }
  text(R.string.membership_credit_plan,2).assertIsDisplayed()
  text(R.string.membership_choose_plan,2,prices.getValue(small.id)).assertDoesNotExist()
  text(R.string.membership_choose_plan,8,prices.getValue(large.id)).performScrollTo().performClick()
  text(R.string.membership_cancel_play).performScrollTo().performClick()
  compose.runOnIdle{
   assertEquals(large,selected)
   assertEquals(small.id,managed)
  }
 }

 @Test fun scheduledAndEndingStatesLeadToFree(){
  val status=mutableStateOf(wallet(current.copy(nextCredits=8)))
  compose.setContent {
   MaterialTheme {
    MembershipSettings(status.value,prices,true,true,{},{},{},
     Modifier.verticalScroll(rememberScrollState()).padding(24.dp))
   }
  }
  text(R.string.membership_change_plan).assertDoesNotExist()
  text(R.string.membership_cancel_play).performScrollTo().assertIsDisplayed()
  compose.runOnIdle{status.value=wallet(current.copy(status="ending"))}
  text(R.string.membership_cancel_play).assertDoesNotExist()
  text(R.string.membership_manage_play).performScrollTo().assertIsDisplayed()
  compose.runOnIdle{status.value=wallet(null)}
  text(R.string.membership_free).performScrollTo().assertIsDisplayed()
  text(R.string.membership_join_plan,2,prices.getValue(small.id)).performScrollTo().assertIsDisplayed()
  text(R.string.membership_join_plan,8,prices.getValue(large.id)).performScrollTo().assertIsDisplayed()
 }
}

@RunWith(AndroidJUnit4::class)
class MembershipNavigationTest {
 @get:Rule val compose=createAndroidComposeRule<MainActivity>()
 private fun text(id:Int)=compose.onNodeWithText(compose.activity.getString(id))

 @Test fun creditsAndMembershipAreReachableFromSettings(){
  assumeFalse(BuildConfig.DEMO)
  compose.onNodeWithTag("open-bookshop").assertIsDisplayed().performClick()
  text(R.string.membership_title).assertDoesNotExist()
  text(R.string.credits_title).assertDoesNotExist()
  compose.onNodeWithTag("bookshop-back").performClick()
  val actions=compose.onNodeWithTag("settings-gesture").fetchSemanticsNode().config[SemanticsActions.CustomActions]
  val openHub=actions.single{it.label==compose.activity.getString(R.string.open_books_family)}
  compose.runOnIdle{check(openHub.action())}
  text(R.string.preferences).performClick()
  text(R.string.credits_title).performClick()
  text(R.string.membership_back_preferences).performClick()
  text(R.string.membership_title).performClick()
  text(R.string.membership_back_preferences).assertIsDisplayed()
  text(R.string.membership_manage_play).assertIsDisplayed()
 }
}
