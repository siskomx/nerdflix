package com.nerdflix.tv

import org.junit.Assert.assertEquals
import org.junit.Test

class ProfileTilesTest {
    @Test
    fun eachProfileIsShownOnceWithTheOneInUseKept() {
        val accounts = listOf(Account("Ana", "old", 2), Account("Ana", "now", 2), Account("Kid", "kid", 3), Account("Unknown", "x"))
        val offered = listOf(SharedProfile(1, "Admin", locked = true), SharedProfile(2, "Ana R"), SharedProfile(3, "Kid", kids = true))
        val tiles = profileTiles(accounts, "now", offered)
        assertEquals(listOf("Ana R" to "now", "Kid" to "kid", "Unknown" to "x", "Admin" to null), tiles.map { it.name to it.account?.token })
        assertEquals(true, tiles.last().offered?.locked)
        assertEquals(listOf("old", "kid", "x"), profileTiles(accounts, "other", emptyList()).map { it.account?.token })
    }
}
