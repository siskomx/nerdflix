package com.nerdflix.tv

import com.nerdflix.host.WebDavLibrary
import com.nerdflix.host.withLibrary
import org.junit.Assert.assertEquals
import org.junit.Test

class WebDavLibraryTest {
    @Test
    fun updatingCredentialsKeepsOtherLibraries() {
        val movies = WebDavLibrary("http://192.168.1.10/movies", "viewer", "old")
        val television = WebDavLibrary("http://192.168.1.10/tv/", "viewer", "tv")
        val updatedMovies = WebDavLibrary("http://192.168.1.10:80/movies/", "viewer", "new")
        val alternatePort = WebDavLibrary("http://192.168.1.10:8080/movies/", "viewer", "other")

        val libraries = listOf(movies).withLibrary(television).withLibrary(updatedMovies).withLibrary(alternatePort)
        assertEquals(listOf(updatedMovies, television, alternatePort), libraries)
    }
}
